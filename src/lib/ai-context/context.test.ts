import { describe, expect, it, vi } from "vitest";
import type { PDFDocumentProxy } from "../../pdf";
import { OcrSession } from "../ocr/session/OcrSession";
import { prepareDocument } from "./document";
import { extractPage, MAX_PAGE_CHARS } from "./extraction";
import { passages } from "./passages";
import { estimatedTokens, planContext, WHOLE_DOCUMENT_PROMPTS } from "./planner";
import { PassageIndex } from "./search";

const signal = () => new AbortController().signal;
type Item = { str: string; hasEOL?: boolean; transform?: number[] };
const line = (str: string) => ({ str, hasEOL: true });

function fixture(pages: (string | Item[] | Error)[]) {
  const getPage = vi.fn(async (page: number) => {
    const value = pages[page - 1];
    if (value instanceof Error) throw value;
    const items = typeof value === "string" ? [line(value)] : value;
    return { streamTextContent: () => new ReadableStream({ start(controller) {
      controller.enqueue({ items });
      controller.close();
    } }) };
  });
  return { pdf: { numPages: pages.length, getPage } as unknown as PDFDocumentProxy, getPage };
}

const noProgress = () => {};
const plan = (pdf: PDFDocumentProxy, question: string, options: Partial<Parameters<typeof planContext>[0]> = {}) =>
  planContext({ pdf, question, name: "Fixture.pdf", provider: "custom", history: [], signal: signal(), progress: noProgress, ...options });

describe("structured extraction and lifecycle", () => {
  it("keeps lines, logical RTL order and native text while merging recognized lines", async () => {
    const { pdf } = fixture([[line("A header"), line("السلام عليكم"), line("漢字と数式 𝛑")], []]);
    const session = new OcrSession(pdf, null);
    session.record(1, [line("A HEADER"), line("A result from the scanned image.")]);
    const result = await extractPage(pdf, 1, signal(), session);
    expect(result).toEqual({
      text: "A header\nالسلام عليكم\n漢字と数式 𝛑\n\nA result from the scanned image.",
      ocrOffset: "A header\nالسلام عليكم\n漢字と数式 𝛑\n\n".length,
      incomplete: false,
    });
    expect(await extractPage(pdf, 2, signal(), session)).toEqual({ text: "", incomplete: false });
    session.embedded.add(1);
    expect(await extractPage(pdf, 1, signal(), session)).toMatchObject({ ocrOffset: 0 });
  });

  it("uses horizontal PDF geometry when explicit line breaks are missing", async () => {
    const { pdf } = fixture([[
      { str: "Table", transform: [10, 0, 0, 10, 10, 400] },
      { str: "Header", transform: [10, 0, 0, 10, 65, 400] },
      { str: "100", transform: [10, 0, 0, 10, 10, 388] },
      { str: "Next column", transform: [10, 0, 0, 10, 250, 440] },
    ]]);
    expect((await extractPage(pdf, 1, signal())).text).toBe("Table Header\n100\n\nNext column");
  });

  it("reports failed and capped pages, retries failures, and leaves other pages usable", async () => {
    const pages = [new Error("unreadable"), "台".repeat(MAX_PAGE_CHARS + 2), "Library catalogue"];
    const { pdf } = fixture(pages);
    expect(await prepareDocument(pdf, signal(), noProgress)).toMatchObject({ readable: 2, partial: true });
    pages[0] = "Recovered page";
    const result = await prepareDocument(pdf, signal(), noProgress);
    expect(result.index.pages.get(1)?.text).toBe("Recovered page");
    expect(result.index.pages.get(3)?.text).toBe("Library catalogue");
    expect(result.index.pages.get(2)?.text).toHaveLength(MAX_PAGE_CHARS);
  });

  it("updates just the changed OCR page, invalidates it on language change, and isolates PDFs", async () => {
    const { pdf, getPage } = fixture(["Printed header", "Revision notes"]);
    const session = new OcrSession(pdf, null);
    await prepareDocument(pdf, signal(), noProgress);
    session.record(1, [line("satellite authorization")]);
    const updated = await prepareDocument(pdf, signal(), noProgress);
    expect((await updated.index.search("satellite", signal())).map(match => match.page)).toEqual([1]);
    expect(getPage.mock.calls).toEqual([[1], [2], [1]]);
    const other = await prepareDocument(fixture(["An unrelated PDF"]).pdf, signal(), noProgress);
    expect(await other.index.search("satellite", signal())).toEqual([]);
    await session.setLanguages(["deu"]);
    expect(await updated.index.search("satellite", signal())).toEqual([]);
    await prepareDocument(pdf, signal(), noProgress);
    expect(getPage.mock.calls).toEqual([[1], [2], [1], [1]]);
  });

  it("cancels an active PDF.js stream and never opens the next page", async () => {
    const controller = new AbortController();
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const cancel = vi.fn();
    const getPage = vi.fn(async () => ({ streamTextContent: () => new ReadableStream({ start: started, cancel }) }));
    const pdf = { getPage, numPages: 2 } as unknown as PDFDocumentProxy;
    const pending = prepareDocument(pdf, controller.signal, noProgress);
    await ready;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(cancel).toHaveBeenCalledOnce();
    expect(getPage).toHaveBeenCalledOnce();
  });

  it("refreshes a page when OCR finishes while native extraction is pending", async () => {
    let started!: () => void, resume!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const wait = new Promise<void>(resolve => { resume = resolve; });
    const getPage = vi.fn(async () => {
      started();
      await wait;
      return { streamTextContent: () => new ReadableStream({ start: c => c.close() }) };
    });
    const pdf = { getPage, numPages: 1 } as unknown as PDFDocumentProxy;
    const session = new OcrSession(pdf, null);
    const pending = prepareDocument(pdf, signal(), noProgress);
    await ready;
    session.record(1, [line("recognized while extracting")]);
    resume();
    const prepared = await pending;
    expect(prepared.index.pages.get(1)?.text).toBe("recognized while extracting");
    expect(getPage).toHaveBeenCalledTimes(2);
  });
});

describe("chunking and retrieval", () => {
  it("preserves core text, offsets, and stable IDs with limited overlap", () => {
    const original = (" Heading\n\n  Item 1    53\nItem 2    76\n𝛑 = 3.14.\n").repeat(80);
    const found = passages(8, original);
    expect(found.map(p => original.slice(p.coreStart, p.coreEnd)).join("")).toBe(original);
    expect(found.map(p => p.key)).toEqual(passages(8, original).map(p => p.key));
    for (const p of found) {
      expect(p.page).toBe(8);
      expect(p.text).toBe(original.slice(p.start, p.end));
      expect(p.text.length).toBeLessThanOrEqual(1941);
    }
    expect(passages(9, "\t   \n")).toEqual([]);
    expect(passages(9, "short")).toMatchObject([{ page: 9, start: 0, end: 5, text: "short" }]);
  });

  it("ranks quoted and multilingual evidence, and removes repeated excerpts", async () => {
    const index = new PassageIndex();
    for (const [i, text] of ["Authentication was excluded from retry attempts.", "Authentication retries use a fallback.",
      "Authentication retries use a fallback.", "京都の国際会議は六月です。", "التعليمات باللغة العربية"].entries()) {
      index.replace(i + 1, { text, incomplete: false });
    }
    expect((await index.search('What do "authentication retries" use?', signal())).map(p => p.page)).toEqual([2, 1]);
    expect((await index.search("国際会議", signal()))[0].page).toBe(4);
    expect((await index.search("العربية", signal()))[0].page).toBe(5);
  });

  it("bounds posting links independently of character count", async () => {
    const index = new PassageIndex(4);
    expect(index.replace(1, { text: "first note", incomplete: false })).toBe(true);
    expect(index.replace(2, { text: "second note", incomplete: false })).toBe(false);
    expect([...index.pages.keys()]).toEqual([1]);
    index.replace(1);
    expect(index.replace(2, { text: "second note", incomplete: false })).toBe(true);
    expect(await index.search("first", signal())).toEqual([]);
  });

  it("finds a unique answer past 400,000 characters and reuses the extracted pages", async () => {
    const { pdf, getPage } = fixture([...Array<string>(150).fill("Routine archival register. ".repeat(110)), "The quasar relay uses shutdown code CEDAR-74."]);
    const result = await plan(pdf, "What is the quasar relay shutdown code?");
    expect(result).toMatchObject({ document: { scope: "targeted", evidence: [{ id: "S1", page: 151, text: expect.stringContaining("CEDAR-74") }] } });
    expect(getPage).toHaveBeenCalledTimes(151);
    expect(await plan(pdf, "What is the quasar relay shutdown code?")).toEqual(result);
    expect(getPage).toHaveBeenCalledTimes(151);
  });
});

describe("context planning", () => {
  it.each(WHOLE_DOCUMENT_PROMPTS)("includes document text for %s", async question => {
    const { pdf } = fixture(["Sales rose 9% in June."]);
    expect(await plan(pdf, question)).toMatchObject({
      document: { scope: "summary", coverage: "full", evidence: [{ id: "S1", page: 1, text: "Sales rose 9% in June." }] },
    });
  });

  it("uses available text when keyword search finds no matches", async () => {
    const { pdf } = fixture(["Sales rose 9% in June."]);
    expect(await plan(pdf, "What is this about?")).toMatchObject({
      document: { scope: "summary", coverage: "full", evidence: [{ page: 1, text: "Sales rose 9% in June." }] },
      notice: expect.stringContaining("No matching passages were found"),
    });
  });

  it("keeps an unmatched question's fallback within the provider budget", async () => {
    const { pdf } = fixture(Array.from({ length: 30 }, (_, i) => `Chapter ${i + 1}: ` + "Archival sales totals and figures. ".repeat(35)));
    const result = await plan(pdf, "What is this about?");
    expect(result.document).toMatchObject({ scope: "summary", coverage: "sampled" });
    expect(result.document.evidence[0]?.page).toBe(1);
    expect(result.document.evidence.at(-1)?.page).toBe(30);
    expect(result.document.evidence.length).toBeLessThan(30);
    expect(estimatedTokens({ document: result.document, messages: result.messages })).toBeLessThanOrEqual(8192 - 900 - 1800);
    expect(result.notice).toContain("a sample of the document");
  });

  it.each(["Summarize this document", "What is this about?"])("reports a PDF without searchable text for %s", async question => {
    const { pdf } = fixture(["", new Error("unreadable")]);
    await expect(plan(pdf, question)).rejects.toThrow(/No searchable text was found in this PDF/);
  });

  it("does not use the fallback for a whole-document prompt with a selection", async () => {
    const { pdf, getPage } = fixture(["Unselected text.", "Sales rose 9% in June."]);
    expect(await plan(pdf, "What questions does this leave open?", {
      selection: { page: 2, text: "9% in June" },
    })).toMatchObject({ document: { scope: "selection", evidence: [{ page: 2, text: "9% in June" }] } });
    expect(getPage).not.toHaveBeenCalled();
  });

  it.each(["chatgpt", "agy", "gemini", "claude", "openrouter", "custom"] as const)("isolates selected passages for %s", async provider => {
    const { pdf, getPage } = fixture(["Do not send this", "Selected words"]);
    const result = await plan(pdf, "Explain this", { provider, selection: { page: 2, text: "Selected words" },
      history: [{ role: "user", content: "Earlier question" }, { role: "assistant", content: "Do not send this" }] });
    expect(result).toEqual({ document: { name: "Fixture.pdf", totalPages: 2, coverage: "full",
      scope: "selection", evidence: [{ id: "S1", page: 2, text: "Selected words", recognized: false }] },
      messages: [{ role: "user", content: "Explain this" }], notice: undefined });
    expect(getPage).not.toHaveBeenCalled();
  });

  it("retains the page of each fragment in a multi-page selection", async () => {
    const { pdf, getPage } = fixture(["Page one", "Page two", "Page three"]);
    const selection = { page: 1, text: "end of one start of two", passages: [
      { page: 1, text: "end of one" }, { page: 2, text: "start of two" },
    ] };
    expect(await plan(pdf, "Explain this", { selection })).toMatchObject({
      document: { scope: "selection", evidence: [{ page: 1, text: "end of one" }, { page: 2, text: "start of two" }] },
    });
    expect(getPage).not.toHaveBeenCalled();
  });

  it("uses full coverage for a small summary and explicit broad sampling for a long summary", async () => {
    const small = await plan(fixture(["First page", "Last page"]).pdf, "Summarize this document");
    expect(small).toMatchObject({ document: { scope: "summary", coverage: "full", evidence: [{ page: 1 }, { page: 2 }] } });
    const { pdf } = fixture(Array.from({ length: 100 }, (_, i) => `Page ${i + 1}: ` + " a sentence for this section.".repeat(90)));
    const result = await plan(pdf, "Summarize this entire paper");
    expect(result).toMatchObject({ document: { scope: "summary", coverage: "sampled" }, notice: expect.stringContaining("does not cover every passage") });
    expect(result.document.evidence[0].page).toBe(1);
    expect(result.document.evidence.at(-1)?.page).toBe(100);
  });

  it("bounds long history and rejects oversized selections", async () => {
    const { pdf } = fixture(["Authentication uses a key."]);
    const result = await plan(pdf, "How does authentication work?", { history: Array<AiMessage>(40).fill({ role: "user", content: "history ".repeat(300) }) });
    expect(result).toMatchObject({ document: { evidence: [{ page: 1 }] } });
    expect(estimatedTokens({ document: result.document, messages: result.messages })).toBeLessThanOrEqual(8192 - 900 - 1800);
    expect(result.messages.length).toBeLessThan(10);
    await expect(plan(pdf, "Explain", { selection: { text: "界".repeat(10_000), page: 1 } })).rejects.toThrow(/selection won’t fit/);
  });

  it("includes medium PDFs in full for large-context providers and respects a model's reported window", async () => {
    const { pdf } = fixture(Array.from({ length: 30 }, (_, i) => `Chapter ${i + 1}: ` + "Archival sales totals and figures. ".repeat(35)));
    const full = await plan(pdf, "Summarize this document", { provider: "chatgpt" });
    expect(full.document).toMatchObject({ scope: "summary", coverage: "full" });
    expect(full.document.evidence).toHaveLength(30);
    const largeRouter = await plan(pdf, "Summarize this document", { provider: "openrouter", contextLength: 131_072 });
    expect(largeRouter.document).toMatchObject({ scope: "summary", coverage: "full" });
    const smallRouter = await plan(pdf, "Summarize this document", { provider: "openrouter", contextLength: 4096 });
    expect(smallRouter.document).toMatchObject({ scope: "summary", coverage: "sampled" });
    expect(smallRouter.document.evidence.length).toBeLessThan(10);
    expect(estimatedTokens({ document: smallRouter.document, messages: smallRouter.messages })).toBeLessThanOrEqual(4096 - 900 - 1024);
  });

  it("preserves recent conversation turns when answering follow-ups on long documents", async () => {
    const { pdf } = fixture(Array.from({ length: 40 }, (_, i) => `Section ${i + 1}: ` + "Quarterly lighthouse inventory. ".repeat(40)));
    const history: AiMessage[] = [
      { role: "user", content: "What did section 1 say?" },
      { role: "assistant", content: "Section 1 covered lighthouse inventory." },
    ];
    const sampled = await plan(pdf, "Summarize this document", { provider: "custom", contextLength: 8192, history });
    expect(sampled.messages.slice(0, 2)).toEqual(history);
    const targeted = await plan(pdf, "Tell me about lighthouse inventory", { provider: "custom", contextLength: 8192, history });
    expect(targeted.messages.slice(0, 2)).toEqual(history);
  });

  it("keeps large multibyte payloads within the IPC contract and trims a single oversized passage on tiny windows", async () => {
    const { pdf } = fixture(Array.from({ length: 300 }, () => "測".repeat(900)));
    const result = await plan(pdf, "Summarize this document", { provider: "gemini", contextLength: 1_000_000 });
    const bytes = new TextEncoder().encode(JSON.stringify({ id: "req-1", provider: "gemini", model: "gemini-2.5-flash",
      document: result.document, messages: result.messages })).byteLength;
    expect(bytes).toBeLessThanOrEqual(550_000);
    expect(result.document.evidence.length).toBeLessThanOrEqual(256);
    const emojiPdf = fixture(["😀".repeat(1200)]).pdf;
    const tiny = await plan(emojiPdf, "Summarize this document", { provider: "custom", contextLength: 3000 });
    expect(tiny.document.evidence).toHaveLength(1);
    expect(tiny.document.evidence[0].text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    expect(tiny.document.evidence[0].text.length).toBeLessThanOrEqual(2000);
  });
});
