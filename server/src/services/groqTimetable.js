const { DAYS } = require('../utils/date');

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const MAX_BASE64_BYTES = 4 * 1024 * 1024; // Groq limit for base64 image requests
const MAX_TEXT_CHARS = 60000; // keep extracted PDF/Excel text well under the model's context

// Compact line format for the vision model: qwen3.8-27b's free/on-demand tier
// caps output at ~1000 tokens/minute. A JSON object repeats every field name
// per entry (~2-2.5x more tokens); plain pipe-separated lines fit a full
// week's timetable comfortably under that budget.
const VISION_SYSTEM_PROMPT = `You extract a class timetable from an image.
Output ONLY plain text lines, nothing else — no JSON, no markdown, no explanation, no header row.

Optional first line (only if you can determine any of it, applies to entries that don't state their own class):
META|<program or empty>|<semester number or empty>|<section or empty>

Then one line per class slot:
ENTRY|<program or empty>|<day or empty>|<period>|<startTime>|<endTime>|<subject>|<subjectCode>|<type>|<faculty>|<room>

Field rules:
- program: which class/group this slot belongs to (e.g. "MCA I", "BCA II(A)"), ONLY if the image lists more than one class/program on the same sheet (a master/consolidated timetable). If the whole image is a single class's timetable, leave this empty (use META instead).
- day: Mon, Tue, Wed, Thu, Fri, Sat or Sun. If the sheet has explicit day columns/labels, use those. If instead the sheet is organised by PERIOD only (a master timetable with no day columns) and each subject ends with a small "(n)" or "(n-m)" in parentheses, that number IS the weekday: 1=Monday, 2=Tuesday, 3=Wednesday, 4=Thursday, 5=Friday, 6=Saturday. A single number is one day; a range like "(4-6)" means output one ENTRY line per weekday in that range (Thu, Fri, Sat), repeating the same subject/period/room on each. Strip the "(n)"/"(n-m)" out of the subject text once read — it is never part of the room or subject. Only leave day empty if you truly cannot find any day information at all.
- period: the period label as printed, or empty if none.
- startTime/endTime: 24-hour HH:MM if the sheet shows clock times, else empty. A cell spanning several periods (labs are usually 2-3) is ONE entry with the full start-end range.
- type: lecture, lab, tutorial or other.
- If one period slot lists more than one class happening in parallel (e.g. different student groups/batches, or several slash-separated subjects sharing one combined day-range you can't confidently split), output one ENTRY line per item — never merge them into one invented subject, and never guess a split you're not sure of.
- Leave a field empty (nothing between the pipes) if unreadable or missing — never invent subject, faculty or room text, and never invent a subject that isn't literally on the sheet. Keep faculty/room exactly as written.
- Skip breaks, lunch, empty cells and free periods.
- Keep every line short — no extra commentary anywhere in the output.`;

const TEXT_SYSTEM_PROMPT = `You extract class timetables from text/table data (extracted from a PDF or spreadsheet) into strict JSON.
Return ONLY a JSON object:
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

Two input shapes you may see:

1) A single-class weekly grid (rows or columns are days: Mon..Sat). Every entry belongs to the one class described in the file. Leave entry-level "program" null and set the top-level program/semester/section instead if stated anywhere in the file.

2) A "## CLASS: <name>" master timetable (one page listing MANY classes). Under each "## CLASS: <name>" heading you'll see "Period <label>:" sections, each followed by "- <raw text>" lines. This format has NO day-name columns — instead each class/subject on a line ends with a small "(n)" or "(n-m)" number in parentheses, which is the WEEKDAY it meets: 1=Monday, 2=Tuesday, 3=Wednesday, 4=Thursday, 5=Friday, 6=Saturday. Rules for this shape:
   - Every entry produced under a "## CLASS: X" heading must have "program": "X" (copy the class heading text exactly).
   - Set "period" from the "Period <label>:" heading (keep the label as printed, e.g. "I(9.00-10.00)"); derive startTime/endTime from the clock range in that label.
   - Read the trailing "(n)" or "(n-m)" on each subject/code as its weekday(s), per the numbering above. A single number ("(6)") -> ONE entry on that weekday. A range ("(4-6)") -> expand into ONE ENTRY PER WEEKDAY in that inclusive range (e.g. "(4-6)" = Thu, Fri, Sat — three separate JSON entries), each with the identical subject/period/room/faculty text repeated, only "day" differs.
   - If a "- " line clearly contains two or more separate parenthetical markers for different parts of the text (e.g. "AI(6)/WD/CF/OS LAB(4-6)" reads as "AI(6)" plus a separate "WD/CF/OS LAB(4-6)"), split it into that many separate entries first, THEN expand each one's own day range as above. Do not try to guess which of several slash-separated subjects happens on which specific day of a shared range — repeat the whole combined subject text identically across every day in its range instead of inventing a split you're not sure of.
   - A "- " line that is just a short trailing fragment with no new subject-like content (e.g. "Floor", continuing the previous line's location) is a wrapped continuation of the "- " line immediately above it — merge it into that entry's room/text instead of creating a new empty entry.
   - Read each raw line's own text ONLY. Do not borrow words from a different line or a different class's line. If a line's subject is genuinely just a room/location/group code with no readable subject name (e.g. only "AEC(5-6)" or "MDC(4-6)"), keep that whole text (minus the day marker) as-is in "subject" — do not invent a fuller subject name for it.

General rules for every entry:
- A room/location is normally the trailing words after the subject and its day-marker (e.g. "R-44", "IC Conf.", "IC Hall", "APJ III Floor", "IGNOU"). The "(n)"/"(n-m)" day-marker itself is never part of the room and never part of the subject text — strip it out once you've read the day(s) from it.
- Do not guess or invent subject, faculty or room text beyond what is literally written. If something is unreadable/absent, use null.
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
  // Timetable sheets without am/pm: 1–6 means afternoon.
  if (!m[3] && h >= 1 && h <= 6) h += 12;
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

// Parses the compact "META|.." / "ENTRY|.." line format the vision model returns.
function parseLineFormat(raw) {
  let program = '';
  let semester = '';
  let section = '';
  const rawEntries = [];

  for (const line of String(raw || '').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    if (t.toUpperCase().startsWith('META|')) {
      const [, p, s, sec] = t.split('|');
      program = p || program;
      semester = s || semester;
      section = sec || section;
    } else if (t.toUpperCase().startsWith('ENTRY|')) {
      const [, prog, day, period, startTime, endTime, subject, subjectCode, type, faculty, room] = t.split('|');
      rawEntries.push({ program: prog, day, period, startTime, endTime, subject, subjectCode, type, faculty, room });
    }
  }
  return { program, semester, section, rawEntries };
}

async function postGroq(body) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    const e = new Error('GROQ_API_KEY not configured on server');
    e.statusCode = 500;
    e.code = 'SERVER_MISCONFIGURED';
    throw e;
  }
  return fetch(GROQ_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Retries on 429 (rate limit), waiting as long as Groq's Retry-After header
// says. A big multi-class upload fires many calls in a row, and a free-tier
// per-minute token bucket can stay exhausted for a while — one retry wasn't
// enough and chunks were silently getting dropped, so this now keeps trying
// (with a growing wait) until the bucket clears or we give up.
const MAX_RETRIES = 5;
async function callGroq(body) {
  let res;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    res = await postGroq(body);
    if (res.status !== 429) break;
    if (attempt === MAX_RETRIES) break;
    const retryAfterHeader = res.headers.get('retry-after');
    const waitSec = retryAfterHeader ? Number(retryAfterHeader) : 8 * (attempt + 1);
    // eslint-disable-next-line no-await-in-loop
    await sleep(Math.min(Math.max(waitSec, 3), 45) * 1000);
  }

  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    const e = new Error(`Groq API error (${res.status}): ${bodyText.slice(0, 300)}`);
    e.statusCode = res.status === 429 ? 429 : 502;
    e.code = 'GROQ_ERROR';
    throw e;
  }

  const json = await res.json();
  return json.choices?.[0]?.message?.content || '';
}

// Timetable image (photo/screenshot) -> draft entries. Needs a vision-capable model.
async function extractFromImage({ imageBase64, mimeType = 'image/jpeg' }) {
  if (!imageBase64) {
    const e = new Error('image is required');
    e.statusCode = 400;
    e.code = 'MISSING_IMAGE';
    throw e;
  }
  if (Buffer.byteLength(imageBase64, 'utf8') > MAX_BASE64_BYTES) {
    const e = new Error('Image too large. Compress or crop it to under ~3 MB and retry.');
    e.statusCode = 413;
    e.code = 'IMAGE_TOO_LARGE';
    throw e;
  }

  const content = await callGroq({
    model: process.env.GROQ_VISION_MODEL || 'qwen/qwen3.8-27b',
    temperature: 0,
    max_completion_tokens: 900, // stay under free-tier OTPM (1000 tok/min) caps
    messages: [
      { role: 'system', content: VISION_SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Extract this timetable.' },
          { type: 'image_url', image_url: { url: `data:${mimeType};base64,${imageBase64}` } },
        ],
      },
    ],
  });

  return shapeResult(parseLineFormat(content));
}

// Timetable already as text (extracted from a PDF or spreadsheet) -> draft entries.
// Plain text-only models work fine here; no vision needed, JSON mode is fine
// since these models don't share the vision model's tight output-token cap.
async function extractFromText({ text, sourceLabel = 'file' }) {
  if (!text || !text.trim()) {
    const e = new Error(`No readable text found in the ${sourceLabel}`);
    e.statusCode = 400;
    e.code = 'EMPTY_TEXT';
    throw e;
  }

  const trimmed = text.slice(0, MAX_TEXT_CHARS);
  const content = await callGroq({
    model: process.env.GROQ_TEXT_MODEL || 'openai/gpt-oss-120b',
    temperature: 0,
    max_completion_tokens: 8192, // per chunk call — small chunks keep this comfortably enough even after day-range expansion
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: TEXT_SYSTEM_PROMPT },
      { role: 'user', content: `Extract this timetable from the following ${sourceLabel} content:\n\n${trimmed}` },
    ],
  });

  let parsed;
  try {
    parsed = JSON.parse(content || '{}');
  } catch {
    const e = new Error('Model returned invalid JSON. Try a clearer file.');
    e.statusCode = 502;
    e.code = 'BAD_MODEL_OUTPUT';
    throw e;
  }

  return shapeResult({
    program: parsed.program,
    semester: parsed.semester,
    section: parsed.section,
    rawEntries: Array.isArray(parsed.entries) ? parsed.entries : [],
  });
}

// Large master sheets (many "## CLASS:" blocks) can silently come back
// truncated — only the first couple of classes — if sent to the model as one
// giant prompt (open-weight/free-tier models seem to lose track of "do every
// class" over a long output, and some tiers cap total output tokens anyway).
// Splitting into small batches keeps every single call short and complete.
const CLASSES_PER_CHUNK = 3; // day-range expansion can multiply one line into several entries

async function extractFromTextBlocks(blocks, { sourceLabel = 'file' } = {}) {
  const chunks = [];
  for (let i = 0; i < blocks.length; i += CLASSES_PER_CHUNK) chunks.push(blocks.slice(i, i + CLASSES_PER_CHUNK));

  // Fully sequential, not parallel: several calls in flight at once were
  // competing for the same per-minute token bucket and pushing each other
  // into repeated 429s that then exhausted their retries — one at a time,
  // with a short pause between, actually finishes faster and more completely.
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
      await sleep(1500);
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
  const failedChunks = failedClasses; // kept for the error-message fallback below

  if (!entries.length && failedChunks.length) {
    const e = new Error(`Could not read the timetable: ${results.find((r) => !r.ok)?.error || 'unknown error'}`);
    e.statusCode = 502;
    e.code = 'GROQ_ERROR';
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
