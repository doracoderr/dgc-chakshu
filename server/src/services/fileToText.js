const XLSX = require('xlsx');
const { pdfToLayoutText, pdfToTextBlocks } = require('./pdfLayout');

// Any spreadsheet-ish workbook (.xlsx, .xls, .csv) -> plain text, sheet by sheet.
function xlsxToText(buffer) {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  return wb.SheetNames.map((name) => {
    const sheet = wb.Sheets[name];
    const csv = XLSX.utils.sheet_to_csv(sheet, { blankrows: false });
    return `Sheet: ${name}\n${csv}`;
  }).join('\n\n');
}

// PDF -> layout-aware text. Only works for "born-digital" PDFs with selectable
// text; scanned/photographed PDFs have no extractable text and the caller
// should fall back to asking for an image instead.
async function pdfToText(buffer) {
  try {
    return await pdfToLayoutText(buffer);
  } catch {
    return '';
  }
}

// Same, but as separate per-class blocks (only meaningful for the "master
// period-grid" shape) so a big department sheet can be sent to the model a
// few classes at a time instead of risking truncation in one giant call.
async function pdfToTextChunks(buffer) {
  try {
    return await pdfToTextBlocks(buffer);
  } catch {
    return { mode: 'plain', blocks: [] };
  }
}

// Heuristic: does this look like a real table, or basically nothing (scanned PDF)?
function looksLikeUsableText(text) {
  const clean = (text || '').replace(/\s+/g, ' ').trim();
  return clean.length >= 80;
}

module.exports = { xlsxToText, pdfToText, pdfToTextChunks, looksLikeUsableText };
