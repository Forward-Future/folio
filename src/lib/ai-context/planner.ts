import type { AiProvider } from "../../ai";
import type { PDFDocumentProxy } from "../../pdf";
import { ocrSession } from "../ocr/session/OcrSession";
import { prepareDocument } from "./document";
import { MAX_EVIDENCE_SOURCES } from "./evidence";
import { passages, type Passage } from "./passages";

export type EvidenceSource = { id: string; page: number; text: string; recognized: boolean };
export type SelectedPassage = { text: string; page: number };
type SelectionScope = SelectedPassage & { passages?: SelectedPassage[] };
export type EvidenceScope = "selection" | "targeted" | "summary";
export type EvidenceDocument = {
  name: string;
  totalPages: number;
  scope: EvidenceScope;
  evidence: EvidenceSource[];
  coverage: "full" | "sampled" | "partial" | "relevant";
};
export type EvidenceReference = Pick<EvidenceSource, "id" | "page">;
export type EvidenceRegistry = { revision: string; sources: EvidenceReference[] };
export class ContextError extends Error {}

const MAX_TARGETED_SOURCES = 24;
const MAX_SELECTION_SOURCES = 24;
const MAX_SAMPLED_SOURCES = 48;
const MAX_NAME = 512;
export const MAX_QUESTION = 4_000;
export const WHOLE_DOCUMENT_PROMPTS = ["Summarize this document", "What are the key takeaways?", "What questions does this leave open?"] as const;
const wholeDocumentQuestions = new Set<string>(WHOLE_DOCUMENT_PROMPTS.map(prompt => prompt.toLowerCase()));
const MAX_MESSAGE = 12_000;
const MAX_HISTORY_MESSAGES = 12;
const MAX_HISTORY_RESERVE_TOKENS = 12_000;
// Leave headroom for id, provider, model and wrapper keys checked by the IPC contract.
const MAX_REQUEST_BYTES = 550_000 - 2_048;
const DEFAULT_WINDOW: Record<AiProvider | "agy", number> = {
  chatgpt: 128_000, agy: 128_000, gemini: 128_000, claude: 128_000, openrouter: 16_384, custom: 8_192,
};
const encoder = new TextEncoder();
const utf8Bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength;

// JSON escaping and Unicode affect the wire size. This deliberately conservative
// estimate leaves room for provider wrappers, system instructions and the answer.
export function estimatedTokens(value: unknown) {
  const json = JSON.stringify(value);
  return 8 + Math.ceil(json.replace(/[^\x00-\x7f]/g, "").length / 3) + json.replace(/[\x00-\x7f]/g, "").length;
}

function queryStrategy(question: string, selection?: SelectedPassage | null) {
  if (selection) return "selection";
  if (wholeDocumentQuestions.has(question.trim().toLowerCase())) return "summary";
  const summary = /^(?:please\s+)?(?:(?:summari[sz]e|(?:give me\s+)?(?:an?\s+)?(?:overview|summary)\s+of)\s+(?:(?:(?:this|the)\s+)?(?:entire|whole|full)\b|(?:this|the)\s+(?:document|paper|book|article|report|pdf)\b(?!['’]s\b))|what are the (?:key|main) (?:takeaways|points)\s*\??\s*$)/i;
  return summary.test(question.trim()) ? "summary" : "targeted";
}

function source(passage: Passage, index: number): EvidenceSource {
  return { id: `S${index + 1}`, page: passage.page, text: passage.text, recognized: passage.recognized };
}

function sample<T>(items: T[], count: number) {
  if (items.length <= count) return items;
  if (count === 1) return [items[Math.floor(items.length / 2)]];
  return Array.from({ length: count }, (_, i) => items[Math.round(i * (items.length - 1) / (count - 1))]);
}

function selectHistory(history: AiMessage[], tokenLimit: number, byteLimit: number) {
  const picked: AiMessage[] = [];
  let tokens = 0;
  let bytes = 0;
  for (const item of history.slice(-MAX_HISTORY_MESSAGES).reverse()) {
    if (!item.content || item.content.length > MAX_MESSAGE) break;
    const prior: AiMessage = { role: item.role, content: item.content };
    const cost = estimatedTokens(prior) + 1;
    const size = utf8Bytes(prior) + 1;
    if (tokens + cost > tokenLimit || bytes + size > byteLimit) break;
    picked.unshift(prior);
    tokens += cost;
    bytes += size;
  }
  while (picked.length && picked[0].role !== "user") {
    const dropped = picked.shift()!;
    tokens -= estimatedTokens(dropped) + 1;
    bytes -= utf8Bytes(dropped) + 1;
  }
  return { picked, tokens, bytes };
}

function fitSinglePassage(passage: Passage, tokenLimit: number, byteLimit: number,
  costOf: (p: Passage) => number, sizeOf: (p: Passage) => number): Passage | null {
  const core: Passage = {
    ...passage, start: passage.coreStart, end: passage.coreEnd,
    text: passage.text.slice(passage.coreStart - passage.start, passage.coreEnd - passage.start),
  };
  if (core.text && costOf(core) <= tokenLimit && sizeOf(core) <= byteLimit) return core;
  let low = 1, high = core.text.length, best: Passage | null = null;
  while (low <= high) {
    const rawMid = Math.floor((low + high) / 2);
    const mid = /[\uD800-\uDBFF]/.test(core.text[rawMid - 1]) ? rawMid - 1 : rawMid;
    if (mid === 0) { low = rawMid + 1; continue; }
    const trimmed = { ...core, end: core.start + mid, coreEnd: core.start + mid, text: core.text.slice(0, mid) };
    if (costOf(trimmed) <= tokenLimit && sizeOf(trimmed) <= byteLimit) {
      best = trimmed;
      low = rawMid + 1;
    } else {
      high = rawMid - 1;
    }
  }
  return best?.text.trim() ? best : null;
}

export async function planContext(args: {
  pdf: PDFDocumentProxy;
  name: string;
  provider: AiProvider | "agy";
  contextLength?: number | null;
  history: AiMessage[];
  question: string;
  selection?: SelectionScope | null;
  signal: AbortSignal;
  progress: (done: number, total: number) => void;
}) {
  const { pdf, name, provider, contextLength, history, question, selection, signal, progress } = args;
  signal.throwIfAborted();
  const strategy = queryStrategy(question, selection);
  const latest: AiMessage = { role: "user", content: question };
  const window = contextLength && Number.isSafeInteger(contextLength) && contextLength > 0
    ? contextLength : DEFAULT_WINDOW[provider];
  const reserve = Math.min(900, Math.floor(window * 0.25)) + Math.min(1800, Math.floor(window / 4));
  const budget = window - reserve;
  if (question.length > MAX_QUESTION) throw new ContextError("Shorten your question to 4,000 characters or fewer.");
  const messages = [latest];
  const document: EvidenceDocument = {
    name: name.slice(0, MAX_NAME), totalPages: pdf.numPages,
    scope: strategy,
    coverage: "full", evidence: [],
  };
  const notices: string[] = [];
  const baseTokens = estimatedTokens({ document, messages });
  const baseBytes = utf8Bytes({ document, messages });
  if (baseTokens > budget || baseBytes > MAX_REQUEST_BYTES) {
    throw new ContextError("This question exceeds the model’s context budget. Try a shorter question or another model.");
  }
  let candidates: Passage[];
  let exhaustive = false;
  let fallback = false;
  if (strategy === "selection" && selection) {
    // Never index or inspect another page for this scope.
    const session = ocrSession(pdf);
    const selected = selection.passages ?? [selection];
    if (selected.length > MAX_SELECTION_SOURCES || selected.reduce((sum, part) => sum + part.text.length, 0) > MAX_SELECTION_SOURCES * 1800) {
      throw new ContextError("This selection is too long. Select a shorter passage and try again.");
    }
    candidates = selected.flatMap(({ text, page }) => {
      const recognized = session?.embedded.has(page) || !!session?.pages.get(page)?.length;
      return passages(page, text, recognized ? 0 : undefined, 1800, 0);
    });
    exhaustive = true;
  } else {
    const { index, total, readable, partial } = await prepareDocument(pdf, signal, progress);
    if (!readable) throw new ContextError("No searchable text was found in this PDF. If it’s a scan, wait for text recognition to finish and try again.");
    if (partial) notices.push("Some pages or parts of pages could not be searched.");
    if (readable < total) notices.push(`Searchable text was available on ${readable} of ${total} ${total === 1 ? "page" : "pages"}.`);
    if (partial || readable < total) document.coverage = "partial";
    const version = ocrSession(pdf)?.version;
    const checkOcr = () => {
      if (version === ocrSession(pdf)?.version) return;
      document.coverage = "partial";
      notices.push("Recognized text changed while preparing this question. Ask again for the latest text.");
    };
    const matches = strategy === "targeted" ? await index.search(question, signal, MAX_TARGETED_SOURCES) : [];
    fallback = strategy === "targeted" && !matches.length;
    if (fallback) {
      document.scope = "summary";
      notices.push("No matching passages were found. Ask AI will use available document text for context.");
    }
    if (document.scope === "summary") {
      const pages = [...index.pages.keys()].sort((a, b) => a - b);
      candidates = pages.flatMap(number => {
        const data = index.pages.get(number);
        return data?.entries.map(({ passage }) => ({
          ...passage, start: passage.coreStart, end: passage.coreEnd, text: data.text.slice(passage.coreStart, passage.coreEnd),
          recognized: data.ocrOffset !== undefined && passage.coreEnd > data.ocrOffset,
        })) ?? [];
      });
      exhaustive = true;
    } else {
      candidates = matches;
      if (document.coverage === "full") document.coverage = "relevant";
    }
    checkOcr();
  }
  signal.throwIfAborted();

  if (!candidates.length) throw new ContextError(selection ? "No readable text was found in the selection."
    : "No searchable text was found in this PDF. Try again after text recognition finishes.");

  const costOf = (passage: Passage) => estimatedTokens(source(passage, MAX_EVIDENCE_SOURCES - 1)) + 1;
  const sizeOf = (passage: Passage) => utf8Bytes(source(passage, MAX_EVIDENCE_SOURCES - 1)) + 1;
  const totalLeft = budget - baseTokens;
  const totalBytesLeft = MAX_REQUEST_BYTES - baseBytes;
  // Hold a share of the budget for recent turns so long documents do not erase follow-up context.
  const reserved = strategy === "selection" ? { tokens: 0, bytes: 0 }
    : selectHistory(history, Math.min(MAX_HISTORY_RESERVE_TOKENS, Math.floor(totalLeft * 0.25)), Math.floor(totalBytesLeft * 0.25));
  let left = totalLeft - reserved.tokens;
  let bytesLeft = totalBytesLeft - reserved.bytes;

  const maxCount = strategy === "selection" ? MAX_SELECTION_SOURCES
    : exhaustive ? MAX_EVIDENCE_SOURCES : MAX_TARGETED_SOURCES;
  let measured = candidates.map(passage => ({ passage, cost: costOf(passage), size: sizeOf(passage) }));
  if (exhaustive) {
    const neededTokens = measured.reduce((sum, entry) => sum + entry.cost, 0);
    const neededBytes = measured.reduce((sum, entry) => sum + entry.size, 0);
    if (measured.length > maxCount || neededTokens > left || neededBytes > bytesLeft) {
      if (strategy === "selection") throw new ContextError("This selection won’t fit in the model’s context. Select a shorter passage or choose another model.");
      if (document.coverage === "full") document.coverage = "sampled";
      notices.push(fallback ? "The available excerpts are a sample of the document."
        : "This summary samples passages across the document. It does not cover every passage.");
      let low = 1, high = Math.min(MAX_SAMPLED_SOURCES, measured.length), best: typeof measured = [];
      while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const sampled = sample(measured, mid);
        const tokens = sampled.reduce((sum, entry) => sum + entry.cost, 0);
        const bytes = sampled.reduce((sum, entry) => sum + entry.size, 0);
        if (tokens <= left && bytes <= bytesLeft) {
          best = sampled;
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }
      measured = best.length ? best : [measured[Math.floor(measured.length / 2)]];
    }
  }

  const chosen: Passage[] = [];
  let skipped = false;
  for (const { passage, cost, size } of measured) {
    if (cost > left || size > bytesLeft || chosen.length === maxCount) { skipped = true; continue; }
    chosen.push(passage);
    left -= cost;
    bytesLeft -= size;
  }
  // On tiny context windows (especially with multibyte scripts), give up the history reserve or overlap before failing.
  if (!chosen.length && strategy !== "selection") {
    const first = measured[0];
    if (first.cost <= totalLeft && first.size <= totalBytesLeft) {
      chosen.push(first.passage);
      skipped = measured.length > 1;
    } else {
      const trimmed = fitSinglePassage(first.passage, totalLeft, totalBytesLeft, costOf, sizeOf);
      if (trimmed) {
        chosen.push(trimmed);
        skipped = true;
      }
    }
  }
  document.evidence = chosen.map((passage, i) => {
    const adjacent = chosen.filter(other => other.page === passage.page && other !== passage);
    const start = adjacent.some(other => other.coreEnd === passage.coreStart) ? passage.coreStart : passage.start;
    const end = adjacent.some(other => other.coreStart === passage.coreEnd) ? passage.coreEnd : passage.end;
    return source({ ...passage, text: passage.text.slice(start - passage.start, end - passage.start) }, i);
  });
  if (skipped && !exhaustive) notices.push("Some matching passages were omitted to fit the model’s context.");
  if (!document.evidence.length) {
    throw new ContextError("The available passage won’t fit in the model’s context. Try a shorter question or choose another model.");
  }
  // Earlier replies may quote pages outside the selection.
  if (strategy === "targeted" || strategy === "summary") {
    const remainingTokens = Math.max(0, budget - estimatedTokens({ document, messages }));
    const remainingBytes = Math.max(0, MAX_REQUEST_BYTES - utf8Bytes({ document, messages }));
    messages.unshift(...selectHistory(history, remainingTokens, remainingBytes).picked);
  }
  return { document, messages, notice: notices.join(" ") || undefined };
}
