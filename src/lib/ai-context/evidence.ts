import { fromMarkdown } from "mdast-util-from-markdown";
import type { EvidenceReference } from "./planner";

export const MAX_EVIDENCE_SOURCES = 256;

export function evidenceSource(sources: readonly EvidenceReference[], id: string, pages: number) {
  const match = /^S([1-9]\d{0,2})$/.exec(id);
  if (!match || Number(match[1]) > MAX_EVIDENCE_SOURCES) return undefined;
  return sources.find(source => source?.id === id && Number.isSafeInteger(source.page)
    && source.page > 0 && source.page <= pages);
}

export const evidenceLabel = (source: EvidenceReference) => `[${source.id} · p. ${source.page}]`;

interface SpanNode {
  type: string;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: SpanNode[];
}

function closingDelimiter(text: string, start: number, delimiter: string, multiline: boolean) {
  for (let j = start; j < text.length; j++) {
    if (!multiline && text[j] === "\n") return -1;
    if (text.startsWith(delimiter, j)) return j;
    if (text[j] === "\\") j++;
  }
  return -1;
}

/** Expand verified prose `[S1]` citations to include page numbers, leaving code, links and math intact. */
export function formatEvidenceText(text: string, sources: readonly EvidenceReference[], pages: number): string {
  if (!sources.length || !text.includes("[S")) return text;
  const skipped: { start: number; end: number }[] = [];
  const visit = (node: SpanNode) => {
    if (["code", "inlineCode", "link", "linkReference", "html", "definition"].includes(node.type)) {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start !== undefined && end !== undefined) skipped.push({ start, end });
      return;
    }
    node.children?.forEach(visit);
  };
  visit(fromMarkdown(text));

  let out = "";
  let i = 0;
  let skipIndex = 0;
  while (i < text.length) {
    while (skipped[skipIndex] && skipped[skipIndex].end <= i) skipIndex++;
    if (skipped[skipIndex] && skipped[skipIndex].start <= i) {
      const end = skipped[skipIndex++].end;
      out += text.slice(i, end);
      i = end;
      continue;
    }
    if (text[i] === "\\") {
      const open = text.slice(i, i + 2);
      if (open === "\\(" || open === "\\[") {
        const end = closingDelimiter(text, i + 2, open === "\\[" ? "\\]" : "\\)", true);
        if (end >= 0) { out += text.slice(i, end + 2); i = end + 2; continue; }
      }
      out += text.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (text.startsWith("$$", i)) {
      const end = closingDelimiter(text, i + 2, "$$", true);
      if (end >= 0) { out += text.slice(i, end + 2); i = end + 2; continue; }
    }
    if (text[i] === "$" && !/\s/.test(text[i + 1] ?? " ")) {
      const end = closingDelimiter(text, i + 1, "$", false);
      if (end > i + 1 && !/\s/.test(text[end - 1]) && !/[\d$]/.test(text[end + 1] ?? "")) {
        out += text.slice(i, end + 1);
        i = end + 1;
        continue;
      }
    }
    if (text[i] === "[" && text[i + 1] === "S") {
      const match = /^\[(S\d{1,3})\]/.exec(text.slice(i, i + 6));
      if (match) {
        const source = evidenceSource(sources, match[1], pages);
        out += source ? evidenceLabel(source) : match[0];
        i += match[0].length;
        continue;
      }
    }
    out += text[i++];
  }
  return out;
}
