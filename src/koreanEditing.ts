import type { EditTarget } from "./contentEditor.worker";

export const hasHangul = (text: string) => /\p{Script=Hangul}/u.test(text);
const han = /\p{Script=Han}/u;
type Run = { str: string; transform: number[]; hasEOL: boolean };

/** Some subset fonts give the two PDF readers different mappings for spaces and punctuation.
 * Accept a separator only when the reader agrees on the same line, letters and positions.
 * Never treat a particular Han character as punctuation throughout a document. */
export function koreanLabels(targets: EditTarget[], items: (Run | { type: string })[]) {
  const starts = new Map<string, number[]>();
  const key = (x: number, y: number) => Math.round(x * 10) + "/" + Math.round(y * 10);
  const runs = items.filter((item): item is Run => "str" in item && !!item.str);
  runs.forEach(({ transform: t }, i) => {
    const k = key(t[4], t[5]);
    const group = starts.get(k);
    if (group) group.push(i);
    else starts.set(k, [i]);
  });
  return targets.map(target => {
    if (!needsKoreanLabel(target)) return target;
    const [x, y] = target.style!.origin;
    const matches = starts.get(key(x, y));
    if (matches?.length !== 1) return target;
    let line = "";
    for (let i = matches[0]; i < runs.length && line.length < target.label.length; i++) {
      const run = runs[i];
      // A column alongside this one can start on the same baseline.
      if (i > matches[0] && (run.transform[4] < x - 0.1 || run.transform[4] > target.box[2] + 0.1)) break;
      if (Math.abs(run.transform[5] - y) > 0.1 || run.transform[1] !== 0 || run.transform[0] <= 0) break;
      line += run.str;
      if (run.hasEOL) break;
    }
    if (line === target.label || line.length !== target.label.length) return target;
    const reader = Array.from(line);
    const original = Array.from(target.label);
    if (reader.length !== original.length || !original.every((ch, i) =>
      ch === reader[i] || (han.test(ch) && /^[\p{Zs}\p{P}]$/u.test(reader[i])))) return target;
    return { ...target, label: line };
  });
}

export function needsKoreanLabel(t: EditTarget) {
  return t.kind === "text" && !!t.style && !t.fitted && hasHangul(t.label) && han.test(t.label);
}
