const crypto = require('node:crypto');
const EXTRACTION_VERSION = 1;
const CHUNK_VERSION = 1;
const CHUNK_TOKENS = 400;
const OVERLAP_TOKENS = 60;

function fingerprint(bytes) {
  return `${bytes.length <= 2 * 1024 * 1024 ? 'sha256:' : 'sha256-full:'}${crypto.createHash('sha256').update(bytes).digest('hex')}:${bytes.length}`;
}

function pageText(items) {
  // Keep item boundaries and line breaks: never merge register names in adjacent cells.
  return items.filter(item => typeof item.str === 'string').map(item => item.str + (item.hasEOL ? '\n' : ' ')).join('').trim();
}

function normalize(text) { return text.normalize('NFC').replace(/[\t\r ]+/g, ' '); }

function chunks(text, budget = CHUNK_TOKENS, overlap = OVERLAP_TOKENS) {
  if (!Number.isInteger(budget) || budget < 8 || overlap < 0 || overlap >= budget) throw new Error('Invalid chunk limits.');
  // Model-independent token estimate; inference enforces each model's actual tokenizer limit.
  const units = [...text.matchAll(/[\p{L}\p{N}_]{1,64}|[^\s\p{L}\p{N}_]/gu)].map(m => ({ start: m.index, end: m.index + m[0].length,
    cost: Math.max(1, Math.ceil(m[0].length / 4)) }));
  const result = [];
  for (let first = 0; first < units.length;) {
    let end = first, count = 0;
    while (end < units.length && (count + units[end].cost <= budget || end === first)) count += units[end++].cost;
    // Prefer a paragraph break near the end, without losing any text.
    if (end < units.length) {
      for (let i = end - 1; i > first + (end - first) * .7; i--) {
        if (text.slice(units[i - 1].end, units[i].start).includes('\n\n')) { end = i; break; }
      }
    }
    const start = units[first].start, finish = units[end - 1].end;
    result.push({ start, end: finish, text: text.slice(start, finish) });
    if (end === units.length) break;
    let next = end, shared = 0;
    while (next > first + 1 && shared + units[next - 1].cost <= overlap) shared += units[--next].cost;
    first = Math.max(first + 1, next);
  }
  return result;
}

function ftsQuery(query) {
  const terms = query.match(/[\p{L}\p{N}_]+/gu) || [];
  return [...new Set(terms)].slice(0, 48).map(term => `"${term}"`).join(' OR ');
}

function fuse(lists, limit) {
  const merged = new Map();
  for (const list of lists) list.forEach((row, rank) => {
    const found = merged.get(row.id) || { ...row, score: 0 };
    found.score += 1 / (60 + rank + 1);
    merged.set(row.id, found);
  });
  const output = [];
  for (const row of [...merged.values()].sort((a, b) => b.score - a.score || a.id - b.id)) {
    if (output.some(other => other.documentId === row.documentId && other.page === row.page &&
      Math.max(0, Math.min(other.end, row.end) - Math.max(other.start, row.start)) > Math.min(other.end - other.start, row.end - row.start) * .3)) continue;
    output.push(row);
    if (output.length >= limit) break;
  }
  return output;
}
module.exports = { EXTRACTION_VERSION, CHUNK_VERSION, chunks, pageText, normalize, fingerprint, ftsQuery, fuse };
