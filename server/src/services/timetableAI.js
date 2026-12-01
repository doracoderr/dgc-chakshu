// Timetable extraction, powered by Google's Gemini API. Gemini's free tier has
// a much bigger per-request output budget and more forgiving rate limits than
// the Groq free tier this used to run on, so the same JSON prompt now serves
// both images and extracted text — no more separate compact line-format for
// vision, and generally fewer/larger chunks needed for big master sheets.
const { DAYS } = require('../utils/date');

const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_TEXT_CHARS = 120000;

const SYSTEM_PROMPT = `You extract class timetables from a college timetable (an image, or text extracted from a PDF/spreadsheet) into strict JSON.
Return ONLY a JSON object, no markdown fences, no commentary:
{
  "program": string|null,
  "semester": number|null,
  "section": string|null,
  "entries": [
    {
      "program": string|null,
      "day": "Mon"|"Tue"|"Wed"|"Thu"|"Fri"|"Sat"|"Sun"|null,
      "period": string|null,
      "startTime": "HH:MM" 24-hour|null,
      "endTime": "HH:MM" 24-hour|null,
      "subject": string,
      "subjectCode": string|null,
      "type": "lecture"|"lab"|"tutorial"|"other",
      "faculty": string|null,
      "room": string|null
    }
  ]
}

The top-level "program"/"semester"/"section" are DEFAULTS used only for entries that don't specify their own "program".

You may see one of these shapes:

1) A single-class weekly grid (rows or columns are days: Mon..Sat, with clock times). Every entry belongs to the one class described in the file/image. Leave entry-level "program" null and set the top-level program/semester/section instead if stated anywhere.

2) A "## CLASS: <name>" master timetable (one page/sheet listing MANY classes, e.g. "MCA I", "BCA II(A)") — OR the same layout directly in an image (a grid where each ROW is a different class/program and each COLUMN is a period number with a clock-time range, not a day). This format has NO day-name columns — instead each subject/code on a line ends with a small "(n)" or "(n-m)" in parentheses, which is the WEEKDAY it meets: 1=Monday, 2=Tuesday, 3=Wednesday, 4=Thursday, 5=Friday, 6=Saturday. Rules for this shape:
   - Every entry belonging to a given row/class must have "program" set to that row's class name exactly as printed (e.g. "MCA I", "BCA I(A)").
   - Set "period" from the column heading (e.g. "I(9.00-10.00)"); derive startTime/endTime from the clock range in that heading.
   - Read the trailing "(n)" or "(n-m)" on each subject/code as its weekday(s) per the numbering above. A single number ("(6)") -> ONE entry on that weekday. A range ("(4-6)") -> expand into ONE ENTRY PER WEEKDAY in that inclusive range (e.g. "(4-6)" = Thu, Fri, Sat — three separate JSON entries), each with the identical subject/period/room/faculty text repeated, only "day" differs.
   - If a cell/line clearly contains two or more separate parenthetical markers for different parts of the text (e.g. "AI(6)/WD/CF/OS LAB(4-6)" reads as "AI(6)" plus a separate "WD/CF/OS LAB(4-6)"), split it into that many separate entries first, THEN expand each one's own day range as above. Do not guess which of several slash-separated subjects happens on which specific day of a shared range — repeat the whole combined subject text identically across every day in its range instead of inventing a split you're not sure of.
   - A short trailing fragment with no new subject-like content (e.g. just "Floor", continuing the previous line's location) is a wrapped continuation of the entry above it — merge it into that entry's room text instead of creating a new empty entry.
   - Read each cell's own text ONLY. Do not borrow words from a different row or a different cell. If a cell is genuinely just a room/location/group code with no readable subject name (e.g. only "AEC(5-6)" or "MDC(4-6)"), keep that whole text (minus the day marker) as-is in "subject" — do not invent a fuller subject name for it.
   - Process EVERY row/class on the sheet — a sheet commonly lists 10-25 classes; do not stop partway through.

General rules for every entry:
- A room/location is normally the trailing words after the subject and its day-marker (e.g. "R-44", "IC Conf.", "IC Hall", "APJ III Floor", "IGNOU"). The "(n)"/"(n-m)" day-marker itself is never part of the room and never part of the subject text — strip it out once you've read the day(s) from it.
- Do not guess or invent subject, faculty or room text beyond what is literally written. If something is unreadable/absent, use null.
- If one period/slot lists more than one class happening in parallel (different student groups/batches), output one entry per item — never merge them into one invented subject.
- Skip breaks, lunch, fully empty cells and free periods.
- Keep faculty and room text exactly as written on the sheet.`;

function normalizeTime(v) {
  if (!v) return undefined;
  const m = String(v).trim().toLowerCase().match(/^(\d{1,2})[:.](\d{2})\s*(am|pm)?$/);
  if (!m) return undefined;
  let h = parseInt(m[1], 10);
  const min = m[2];
  if (m[3] === 'pm' && h < 12) h += 12;
  if (m[3] === 'am' && h === 12) h = 0;
  if (!m[3] && h >= 1 && h <= 8) h += 12; // odd-sem sheets without am/pm: 1-8 means afternoon
  if (h > 23) return undefined;
  return `${String(h).padStart(2, '0')}:${min}`;
}

function normalizeDay(v) {
  if (!v) return undefined;
  const k = String(v).trim().slice(0, 3).toLowerCase();
  return DAYS.find((d) => d.toLowerCase() === k);
}

function normalizeType(v) {
  const t = String(v || '').toLowerCase();
  return ['lecture', 'lab', 'tutorial'].includes(t) ? t : 'other';
}

// A "Period I(9.00-10.00)" style label -> [start, end] in 24h, if present.
// These sheets print the school day as a continuous run of periods starting
// at 9am with no am/pm marker, so any hour 1-8 appearing after period III or
// so is really 1-8 PM — shift each side of the range independently.
function timesFromPeriodLabel(label) {
  const m = String(label || '').match(/(\d{1,2})[.:](\d{2})\s*-\s*(\d{1,2})[.:](\d{2})/);
  if (!m) return [undefined, undefined];
  const shift = (h) => (h >= 1 && h <= 8 ? h + 12 : h);
  const sh = shift(Number(m[1]));
  const eh = shift(Number(m[3]));
  return [`${String(sh).padStart(2, '0')}:${m[2]}`, `${String(eh).padStart(2, '0')}:${m[4]}`];
}

function shapeEntry(r, defaults) {
  const [pStart, pEnd] = r.startTime || r.endTime ? [undefined, undefined] : timesFromPeriodLabel(r.period);
  return {
    program: (r.program && String(r.program).trim()) || defaults.program || '',
    semester: r.semester != null ? Number(r.semester) || undefined : defaults.semester || undefined,
    section: (r.section && String(r.section).trim()) || defaults.section || '',
    day: normalizeDay(r.day),
    period: r.period ? String(r.period) : '',
    startTime: normalizeTime(r.startTime) || pStart,
    endTime: normalizeTime(r.endTime) || pEnd,
    subject: r.subject ? String(r.subject).trim() : '',
    subjectCode: r.subjectCode ? String(r.subjectCode).trim() : '',
    type: normalizeType(r.type),
    facultyName: r.faculty ? String(r.faculty).trim() : '',
    roomLabel: r.room ? String(r.room).trim() : '',
  };
}

function shapeResult({ program, semester, section, rawEntries }) {
  const defaults = { program: program || '', semester: Number(semester) || undefined, section: section || '' };
  const entries = rawEntries.map((r) => shapeEntry(r, defaults)).filter((r) => r.subject);
  return { program: defaults.program, semester: defaults.semester || null, section: defaults.section, entries };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_RETRIES = 5;

async function postGemini(parts) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    const e = new Error('GEMINI_API_KEY not configured on server');
    e.statusCode = 500;
    e.code = 'SERVER_MISCONFIGURED';
    throw e;
  }
  const model = process.env.GEMINI_MODEL || 'gemini-flash-lite-latest';
  return fetch(`${GEMINI_URL}/${model}:generateContent?key=${apiKey}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts }],
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      generationConfig: { temperature: 0, maxOutputTokens: 32768, responseMimeType: 'application/json' },
    }),
  });
}

// Retries on 429 (rate limit) / 503 (overloaded) — a big multi-class upload
// fires several calls in a row, and a free-tier bucket can stay exhausted for
// a moment; keep trying with a growing wait rather than giving up on the
// first hiccup and silently dropping that chunk's classes.
async function callGemini(parts) {
  let res;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    res = await postGemini(parts);
    if (res.status !== 429 && res.status !== 503) break;
    if (attempt === MAX_RETRIES) break;
    const retryAfterHeader = res.headers.get('retry-after');
    const waitSec = retryAfterHeader ? Number(retryAfterHeader) : 6 * (attempt + 1);
    // eslint-disable-next-line no-await-in-loop
    await sleep(Math.min(Math.max(waitSec, 3), 45) * 1000);
  }

  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    const e = new Error(`Gemini API error (${res.status}): ${bodyText.slice(0, 300)}`);
    e.statusCode = res.status === 429 ? 429 : 502;
    e.code = 'GEMINI_ERROR';
    throw e;
  }

  const json = await res.json();
  const candidate = json.candidates?.[0];
  if (candidate?.finishReason === 'MAX_TOKENS') {
    const e = new Error('Response got cut off (too much content for one request) — try a smaller file or fewer classes at once.');
    e.statusCode = 502;
    e.code = 'TRUNCATED';
    throw e;
  }
  return candidate?.content?.parts?.map((p) => p.text || '').join('') || '';
}

function parseJson(content, hint) {
  try {
    return JSON.parse(content || '{}');
  } catch {
    const e = new Error(`Model returned invalid JSON. ${hint}`);
    e.statusCode = 502;
    e.code = 'BAD_MODEL_OUTPUT';
    throw e;
  }
}

// Timetable image (photo/screenshot) -> draft entries.
async function extractFromImage({ imageBase64, mimeType = 'image/jpeg' }) {
  if (!imageBase64) {
    const e = new Error('image is required');
    e.statusCode = 400;
    e.code = 'MISSING_IMAGE';
    throw e;
  }
  if (Buffer.byteLength(imageBase64, 'utf8') > MAX_IMAGE_BYTES) {
    const e = new Error('Image too large. Compress or crop it and retry.');
    e.statusCode = 413;
    e.code = 'IMAGE_TOO_LARGE';
    throw e;
  }

  const content = await callGemini([
    { text: 'Extract this timetable.' },
    { inline_data: { mime_type: mimeType, data: imageBase64 } },
  ]);
  const parsed = parseJson(content, 'Try a clearer image.');
  return shapeResult({
    program: parsed.program,
    semester: parsed.semester,
    section: parsed.section,
    rawEntries: Array.isArray(parsed.entries) ? parsed.entries : [],
  });
}

// Timetable already as text (extracted from a PDF or spreadsheet) -> draft entries.
async function extractFromText({ text, sourceLabel = 'file' }) {
  if (!text || !text.trim()) {
    const e = new Error(`No readable text found in the ${sourceLabel}`);
    e.statusCode = 400;
    e.code = 'EMPTY_TEXT';
    throw e;
  }

  const trimmed = text.slice(0, MAX_TEXT_CHARS);
  const content = await callGemini([{ text: `Extract this timetable from the following ${sourceLabel} content:\n\n${trimmed}` }]);
  const parsed = parseJson(content, 'Try a clearer file.');
  return shapeResult({
    program: parsed.program,
    semester: parsed.semester,
    section: parsed.section,
    rawEntries: Array.isArray(parsed.entries) ? parsed.entries : [],
  });
}

// Large master sheets (many "## CLASS:" blocks) are still sent a handful of
// classes at a time rather than all at once: Gemini's per-request output
// budget is much bigger than Groq's ever was, but a 20+ class sheet can still
// be a lot of expanded (day-range-exploded) entries for one response, and
// smaller requests are also just quicker to retry individually on a hiccup.
const CLASSES_PER_CHUNK = 6;

async function extractFromTextBlocks(blocks, { sourceLabel = 'file' } = {}) {
  const chunks = [];
  for (let i = 0; i < blocks.length; i += CLASSES_PER_CHUNK) chunks.push(blocks.slice(i, i + CLASSES_PER_CHUNK));

  const results = [];
  for (let i = 0; i < chunks.length; i += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      results.push({ ok: true, ...(await extractFromText({ text: chunks[i].join('\n\n'), sourceLabel })) });
    } catch (err) {
      results.push({ ok: false, error: err.message || 'unknown error' });
    }
    if (i < chunks.length - 1) {
      // eslint-disable-next-line no-await-in-loop
      await sleep(800);
    }
  }

  const classNameRe = /^## CLASS: (.+)$/m;
  const entries = [];
  let program = '';
  let semester = null;
  let section = '';
  const failedClasses = [];
  results.forEach((r, i) => {
    if (r.ok) {
      entries.push(...r.entries);
      program = program || r.program;
      semester = semester ?? r.semester;
      section = section || r.section;
    } else {
      const names = chunks[i].map((b) => (b.match(classNameRe) || [])[1]).filter(Boolean);
      failedClasses.push(...(names.length ? names : [`batch ${i + 1}`]));
    }
  });

  if (!entries.length && failedClasses.length) {
    const e = new Error(`Could not read the timetable: ${results.find((r) => !r.ok)?.error || 'unknown error'}`);
    e.statusCode = 502;
    e.code = 'GEMINI_ERROR';
    throw e;
  }

  return {
    program,
    semester,
    section,
    entries,
    warning: failedClasses.length
      ? `Could not read: ${failedClasses.join(', ')}. Upload the same file again to try just filling in the rest (already-reviewed classes below are safe either way).`
      : undefined,
  };
}

module.exports = { extractFromImage, extractFromText, extractFromTextBlocks };
