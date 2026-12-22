import { passages, type Passage } from "./passages";
import type { PageText } from "./extraction";

export const normalize = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "word" }) : undefined;
const unspaced = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const stop = new Set("a an about are as at be by can did do does for from has how i in is it me of on or that the their this to was were what when where which who why will with would you your".split(" "));
// Equal scores should not crowd out later pages in a long document.
const pageOrder = (page: number) => Math.imul(page, 2_654_435_761) >>> 0;

function* terms(text: string) {
  for (const match of normalize(text).matchAll(/[\p{L}\p{M}\p{N}]+/gu)) {
    const token = match[0];
    if (unspaced.test(token)) {
      if (segmenter) {
        for (const part of segmenter.segment(token)) if (part.isWordLike && part.segment.length <= 64) yield part.segment;
      }
      // Single-character queries and compounds can cross dictionary boundaries.
      let previous = "";
      for (const character of token) {
        if (!segmenter) yield character;
        if (previous) yield previous + character;
        previous = character;
      }
      if (token.length <= 2) yield token;
    } else if (token.length > 64) {
      yield token.slice(0, 48) + "…" + token.slice(-16);
    } else if (!stop.has(token)) {
      yield token;
      // Lower-weight stems can match related inflections without outranking exact words.
      const stem = /^conclu(?:d|s)/.test(token) ? "conclu"
        : token.replace(/(?:ations?|ings?|ers?|edly|ed|s)$/u, "");
      if (/^[a-z]+$/.test(token) && stem.length >= 4) yield "~" + stem;
    }
  }
}

export function timeSlice(signal: AbortSignal) {
  let started = performance.now();
  return async () => {
    signal.throwIfAborted();
    if (performance.now() - started < 10) return;
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    signal.throwIfAborted();
    started = performance.now();
  };
}

type Entry = { passage: Passage; frequencies: Map<string, number>; length: number };
type IndexedPage = PageText & { entries: Entry[] };

export class PassageIndex {
  readonly pages = new Map<number, IndexedPage>();
  #postings = new Map<string, Map<Entry, number>>();
  #links = 0;
  #length = 0;
  #count = 0;
  chars = 0;

  constructor(private readonly maxLinks = 500_000) {}

  replace(page: number, data?: PageText): boolean {
    const old = this.pages.get(page);
    if (old) {
      for (const entry of old.entries) {
        for (const term of entry.frequencies.keys()) {
          const posting = this.#postings.get(term)!;
          posting.delete(entry);
          if (!posting.size) this.#postings.delete(term);
        }
        this.#count--;
        this.#length -= entry.length;
        this.#links -= entry.frequencies.size;
      }
      this.pages.delete(page);
      this.chars -= old.text.length;
    }
    if (!data) return true;
    const entries = passages(page, data.text, data.ocrOffset).map(passage => {
      const frequencies = new Map<string, number>();
      let length = 0;
      for (const term of terms(data.text.slice(passage.coreStart, passage.coreEnd))) {
        frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
        length++;
      }
      return { passage, frequencies, length };
    });
    const links = entries.reduce((sum, entry) => sum + entry.frequencies.size, 0);
    if (this.#links + links > this.maxLinks) return false;
    for (const entry of entries) {
      for (const [term, frequency] of entry.frequencies) {
        let posting = this.#postings.get(term);
        if (!posting) this.#postings.set(term, posting = new Map());
        posting.set(entry, frequency);
      }
      this.#length += entry.length;
      this.#count++;
    }
    this.#links += links;
    this.chars += data.text.length;
    this.pages.set(page, { ...data, entries });
    return true;
  }

  async search(query: string, signal: AbortSignal, limit = 24): Promise<Passage[]> {
    const scores = new Map<Entry, number>();
    const pause = timeSlice(signal);
    const average = this.#length / (this.#count || 1) || 1;
    const literal = normalize(query.match(/["“]([^"”]+)["”]/u)?.[1] ?? query);
    let visited = 0;
    for (const term of new Set(terms(query))) {
      const posting = this.#postings.get(term);
      if (!posting) continue;
      const idf = Math.log1p((this.#count - posting.size + 0.5) / (posting.size + 0.5));
      for (const [entry, frequency] of posting) {
        const bonus = idf * frequency * 2.2 / (frequency + 1.2 * (0.25 + 0.75 * entry.length / average));
        scores.set(entry, (scores.get(entry) ?? 0) + bonus * (term.startsWith("~") ? 0.35 : 1));
        if (++visited % 256 === 0) await pause();
      }
    }
    if (literal.includes(" ") && literal.length <= 240) {
      for (const [entry, score] of scores) {
        if (normalize(entry.passage.text).includes(literal)) scores.set(entry, score * 1.6);
        if (++visited % 64 === 0) await pause();
      }
    }
    const found: Passage[] = [], seen = new Set<string>();
    for (const [entry] of [...scores].sort(([a, x], [b, y]) => y - x
      || pageOrder(a.passage.page) - pageOrder(b.passage.page) || a.passage.start - b.passage.start)) {
      if (!this.pages.get(entry.passage.page)?.entries.includes(entry)) continue;
      const key = normalize(entry.passage.text);
      if (seen.has(key)) continue;
      seen.add(key);
      found.push(entry.passage);
      if (found.length === limit) break;
    }
    signal.throwIfAborted();
    return found;
  }

}
