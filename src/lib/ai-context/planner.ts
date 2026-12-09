import type { AiProvider } from "../../ai";
import type { PDFDocumentProxy } from "../../pdf";
import { ocrSession } from "../ocr/session/OcrSession";
import { prepareDocument } from "./document";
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

const MAX_SOURCES = 24;
const MAX_NAME = 512;
export const MAX_QUESTION = 4_000;
export const WHOLE_DOCUMENT_PROMPTS = ["Summarize this document", "What are the key takeaways?", "What questions does this leave open?"] as const;
const wholeDocumentQuestions = new Set<string>(WHOLE_DOCUMENT_PROMPTS.map(prompt => prompt.toLowerCase()));
const MAX_MESSAGE = 12_000;
const FALLBACK_WINDOW: Record<AiProvider | "agy", number> = { chatgpt: 8192, agy: 8192, gemini: 8192, claude: 8192, openrouter: 8192, custom: 4096 };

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

function sample(items: Passage[], count: number) {
  if (items.length <= count) return items;
  if (count === 1) return [items[Math.floor(items.length / 2)]];
  return Array.from({ length: count }, (_, i) => items[Math.round(i * (items.length - 1) / (count - 1))]);
}

export async function planContext(args: {
  pdf: PDFDocumentProxy;
  name: string;
  provider: AiProvider | "agy";
  history: AiMessage[];
  question: string;
  selection?: SelectionScope | null;
  signal: AbortSignal;
  progress: (done: number, total: number) => void;
}) {
  const { pdf, name, provider, history, question, selection, signal, progress } = args;
  signal.throwIfAborted();
  const strategy = queryStrategy(question, selection);
  const latest: AiMessage = { role: "user", content: question };
  const window = FALLBACK_WINDOW[provider];
  const budget = window - 900 - Math.min(1800, Math.floor(window / 4));
  if (question.length > MAX_QUESTION) throw new ContextError("Shorten your question to 4,000 characters or fewer.");
  const messages = [latest];
  const document: EvidenceDocument = {
    name: name.slice(0, MAX_NAME), totalPages: pdf.numPages,
    scope: strategy,
    coverage: "full", evidence: [],
  };
  const notices: string[] = [];
  if (estimatedTokens({ document, messages }) > budget) {
    throw new ContextError("This question exceeds the model’s context budget. Try a shorter question or another model.");
  }
  let candidates: Passage[];
  let exhaustive = false;
  let fallback = false;
  if (strategy === "selection" && selection) {
    // Never index or inspect another page for this scope.
    const session = ocrSession(pdf);
    const selected = selection.passages ?? [selection];
    if (selected.length > MAX_SOURCES || selected.reduce((sum, part) => sum + part.text.length, 0) > MAX_SOURCES * 1800) {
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
    const matches = strategy === "targeted" ? await index.search(question, signal) : [];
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

  const baseCost = estimatedTokens({ document, messages });
  const costOf = (passage: Passage) => estimatedTokens(source(passage, MAX_SOURCES)) + 1;
  let left = budget - baseCost;
  if (!candidates.length) throw new ContextError(selection ? "No readable text was found in the selection."
    : "No searchable text was found in this PDF. Try again after text recognition finishes.");
  if (exhaustive && (candidates.length > MAX_SOURCES || candidates.reduce((sum, candidate) => sum + costOf(candidate), 0) > left)) {
    if (strategy === "selection") throw new ContextError("This selection won’t fit in the model’s context. Select a shorter passage or choose another model.");
    if (document.coverage === "full") document.coverage = "sampled";
    notices.push(fallback ? "The available excerpts are a sample of the document."
      : "This summary samples passages across the document. It does not cover every passage.");
    for (let count = Math.min(MAX_SOURCES, candidates.length); count >= 1; count--) {
      const sampled = sample(candidates, count);
      if (sampled.reduce((sum, candidate) => sum + costOf(candidate), 0) <= left) {
        candidates = sampled;
        break;
      }
      if (count === 1) candidates = [];
    }
  }

  const chosen: Passage[] = [];
  let skipped = false;
  for (const passage of candidates) {
    const cost = costOf(passage);
    if (cost > left || chosen.length === MAX_SOURCES) { skipped = true; continue; }
    chosen.push(passage);
    left -= cost;
  }
  document.evidence = chosen.map((passage, i) => {
    const adjacent = chosen.filter(other => other.page === passage.page && other !== passage);
    const start = adjacent.some(other => other.coreEnd === passage.coreStart) ? passage.coreStart : passage.start;
    const end = adjacent.some(other => other.coreStart === passage.coreEnd) ? passage.coreEnd : passage.end;
    return source({ ...passage, text: passage.text.slice(start - passage.start, end - passage.start) }, i);
  });
  if (skipped) notices.push("Some matching passages were omitted to fit the model’s context.");
  if (!document.evidence.length) {
    throw new ContextError("The available passage won’t fit in the model’s context. Try a shorter question or choose another model.");
  }
  // Earlier replies may quote pages outside the selection.
  if (strategy === "targeted" || strategy === "summary") {
    for (const item of history.slice(-12).reverse()) {
      if (!item.content || item.content.length > MAX_MESSAGE) break;
      const prior = { role: item.role, content: item.content };
      const cost = estimatedTokens(prior) + 1;
      if (cost > left) break;
      messages.unshift(prior);
      left -= cost;
    }
    const firstUser = messages.findIndex(message => message.role === "user");
    if (firstUser > 0) messages.splice(0, firstUser);
  }
  return { document, messages, notice: notices.join(" ") || undefined };
}
