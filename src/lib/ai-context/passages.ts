export type Passage = { key: string; page: number; start: number; end: number; coreStart: number; coreEnd: number; text: string; recognized: boolean };

// Overlap excerpts for context while scoring each word only once.
export function passages(page: number, text: string, ocrOffset?: number, size = 1600, overlap = 170): Passage[] {
  const result: Passage[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + size);
    if (end < text.length) {
      const tailStart = start + Math.floor(size * 0.55);
      const tail = text.slice(tailStart, end);
      const paragraph = tail.lastIndexOf("\n\n");
      const sentence = Array.from(tail.matchAll(/[.!?。！？](?:\s+|$)/gu)).at(-1);
      const space = Array.from(tail.matchAll(/\s+/gu)).at(-1);
      const split = sentence ?? space;
      if (paragraph >= 0) end = tailStart + paragraph + 2;
      else if (split) end = tailStart + split.index + split[0].length;
      if (/[\uDC00-\uDFFF]/.test(text[end])) end++;
    }
    const core = text.slice(start, end);
    if (core.trim()) result.push({ key: `${page}:${start}`, page, start, end, coreStart: start, coreEnd: end, text: core,
      recognized: ocrOffset !== undefined && end > ocrOffset });
    start = end;
  }
  return result.map(passage => {
    if (overlap <= 0) return passage;
    let from = Math.max(0, passage.start - overlap);
    let to = Math.min(text.length, passage.end + overlap);
    const boundary = from ? text.slice(from, passage.start).search(/\s/u) : -1;
    if (boundary >= 0) from += boundary + 1;
    const nextBoundary = to < text.length ? text.slice(passage.end, to).search(/\s+\S*$/u) : -1;
    if (nextBoundary >= 0) to = passage.end + nextBoundary;
    if (/[\uDC00-\uDFFF]/.test(text[from])) from++;
    if (/[\uDC00-\uDFFF]/.test(text[to])) to--;
    return { ...passage, start: from, end: to, text: text.slice(from, to), recognized: ocrOffset !== undefined && to > ocrOffset };
  });
}
