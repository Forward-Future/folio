import { describe, expect, it, vi } from "vitest";
import { PDFDocument, PDFHexString, PDFName, PDFRef, PDFString } from "pdf-lib";
import { AttachmentError, attachmentBytes, firstAttachments, listAttachments, pageAttachments, plainText, readAttachment,
  readWithin, runsWhenOpened, saveName, scanAttachments, type AttachmentScan } from "./attachments";
import { protectedByOwner } from "./testing/fixtures";
import { handPdf, pack, streamOf, withAttachment } from "./testing/handPdf";
import { openPdf } from "./testing/pdfjs";

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
};
const flushScan = () => new Promise(resolve => setTimeout(resolve, 0));
const readyToScan = () => ({ onePageRendered: Promise.resolve(), pagesPromise: Promise.resolve() });
const pageFile = { id: "page:2:8R", page: 2, name: "notes.txt", description: "" };
const scanPdf = () => ({ numPages: 3, getData: vi.fn(async () => new Uint8Array()),
  getAttachments: vi.fn(async () => new Map([["doc", { filename: "original.txt", description: "" }]])),
  getPage: vi.fn(async (page: number) => ({ ref: { num: page + 2, gen: 0 }, getAnnotations: vi.fn() })) });
// A scanner-only stub omits the unrelated methods the viewer uses.
const scanStub = (pdf: ReturnType<typeof scanPdf>) => pdf as unknown as Parameters<typeof scanAttachments>[0];
const discovery = () => vi.fn<NonNullable<Parameters<typeof scanAttachments>[5]>>().mockResolvedValue({ files: [pageFile], more: false, partial: false });

describe("page attachment discovery", () => {
  it.each(["loading", "running", "saving", "refusal", "close"])("prioritizes Save without overlapping workers (%s)", async phase => {
    const pdf = scanPdf(), bytes = deferred<Uint8Array<ArrayBuffer>>(), controller = new AbortController(), states: AttachmentScan[] = [];
    pdf.getData.mockImplementation(() => Promise.resolve(new Uint8Array([42])));
    if (phase === "loading") pdf.getData.mockReturnValueOnce(bytes.promise);
    const events: string[] = [];
    let finishSave!: () => void;
    vi.stubGlobal("Worker", class {
      name = "";
      onmessage!: (event: { data: unknown }) => void;
      postMessage(data: { source: Uint8Array; pages?: unknown }, transfer: Transferable[]) {
        const copy = structuredClone(data.source, { transfer });
        this.name = data.pages ? "scan" : "save";
        events.push(this.name + ":" + copy[0]);
        if (!data.pages) finishSave = () => this.onmessage({ data: phase === "refusal" ? { error: "refused" } : { result: new Blob(["ok"]) } });
        else if (events.includes("stop save")) this.onmessage({ data: { result: { files: [pageFile], partial: false, more: false } } });
      }
      terminate() { events.push("stop " + this.name); }
    });
    try {
      const render = deferred<void>();
      const done = scanAttachments(scanStub(pdf), { ...readyToScan(), onePageRendered: render.promise }, controller.signal, s => states.push(s));
      if (phase !== "saving") render.resolve();
      await flushScan();
      expect(states.at(-1)?.files[0].id).toBe("doc");
      const save = readAttachment(pdf, states.at(-1)!.files[0], controller.signal);
      render.resolve();
      bytes.resolve(new Uint8Array([42]));
      await flushScan();
      const interrupted = phase === "loading" || phase === "saving" ? [] : ["scan:42", "stop scan"];
      expect(events).toEqual([...interrupted, "save:42"]);
      expect(pdf.getData).toHaveBeenCalledTimes(interrupted.length ? 2 : 1);
      if (phase === "close") {
        controller.abort();
        await expect(save).rejects.toMatchObject({ name: "AbortError" });
        await done;
        expect(events).toEqual([...interrupted, "save:42", "stop save"]);
        expect(pdf.getData).toHaveBeenCalledTimes(2);
        return;
      }
      finishSave();
      if (phase === "refusal") await expect(save).rejects.toThrow("refused");
      else expect(await (await save).text()).toBe("ok");
      await done;
      expect(events).toEqual([...interrupted, "save:42", "stop save", "scan:42", "stop scan"]);
      expect(states.at(-1)).toMatchObject({ state: "complete", files: [{ id: "doc" }, pageFile] });
    } finally { controller.abort(); vi.unstubAllGlobals(); }
  });
  it("publishes documents before render, waits for listing, and collects page references sequentially", async () => {
    const pdf = scanPdf(), listing = deferred<void>(), render = deferred<void>(), first = deferred<void>(), requested = deferred<void>();
    const documents = await pdf.getAttachments(), states: AttachmentScan[] = [], discover = discovery();
    pdf.getAttachments.mockImplementation(async () => { await listing.promise; return documents; });
    pdf.getPage.mockImplementation(async page => { if (page === 1) { requested.resolve(); await first.promise; } return { ref: { num: page + 2, gen: 0 }, getAnnotations: vi.fn() }; });
    const done = scanAttachments(scanStub(pdf), { ...readyToScan(), onePageRendered: render.promise }, new AbortController().signal, s => states.push(s), 5, discover);
    await flushScan(); expect(pdf.getPage).not.toHaveBeenCalled();
    listing.resolve(); await flushScan();
    expect(states.at(-1)).toMatchObject({ state: "pending", files: [{ id: "doc" }] });
    expect(pdf.getPage).not.toHaveBeenCalled(); render.resolve(); await requested.promise;
    expect(pdf.getPage.mock.calls).toEqual([[1]]); first.resolve(); await done;
    expect(pdf.getPage.mock.calls).toEqual([[1], [2], [3]]);
    for (const result of pdf.getPage.mock.results) expect((await result.value).getAnnotations).not.toHaveBeenCalled();
    expect(discover.mock.calls[0].slice(1)).toEqual([[{ num: 3, gen: 0 }, { num: 4, gen: 0 }, { num: 5, gen: 0 }], expect.any(AbortSignal), 4]);
    expect(states.at(-1)).toMatchObject({ state: "complete", files: [{ id: "doc" }, pageFile], partial: false });
  });
  it("retains document rows without page work when render is absent, rejects, or initialization fails", async () => {
    for (const failure of ["absent", "render", "initialization"]) {
      const pdf = scanPdf(), discover = discovery(), states: AttachmentScan[] = [];
      const ready = failure === "absent" ? undefined : {
        onePageRendered: failure === "render" ? Promise.reject(Error()) : new Promise(() => {}),
        pagesPromise: failure === "initialization" ? Promise.reject(Error()) : Promise.resolve(),
      };
      await scanAttachments(scanStub(pdf), ready, new AbortController().signal, s => states.push(s), 5, discover);
      expect(pdf.getPage).not.toHaveBeenCalled(); expect(discover).not.toHaveBeenCalled();
      expect(states.at(-1)).toMatchObject({ state: "partial", files: [{ id: "doc" }], partial: true });
    }
  });
  it.each(["listed", "empty", "failed", "unrendered", "overflow"])("only lists document attachments for protected PDFs (%s)", async outcome => {
    const pdf = scanPdf(), discover = discovery(), states: AttachmentScan[] = [], render = deferred<void>();
    if (outcome === "empty") pdf.getAttachments.mockResolvedValue(new Map());
    if (outcome === "failed") pdf.getAttachments.mockRejectedValue(Error());
    const ready = { ...readyToScan(), skipPageScan: true };
    if (outcome === "unrendered") ready.onePageRendered = render.promise;
    const limit = outcome === "overflow" ? 0 : 5;
    let settled = false;
    const done = scanAttachments(scanStub(pdf), ready, new AbortController().signal, s => states.push(s), limit, discover)
      .then(() => { settled = true; });
    try {
      await flushScan();
      expect(settled).toBe(true);
    } finally { render.resolve(); await done; }
    expect(pdf.getAttachments).toHaveBeenCalledTimes(1);
    expect(pdf.getPage).not.toHaveBeenCalled();
    expect(pdf.getData).not.toHaveBeenCalled();
    expect(discover).not.toHaveBeenCalled();
    expect(states).toMatchObject([{
      state: outcome === "failed" ? "partial" : outcome === "overflow" ? "truncated" : "complete",
      files: outcome === "listed" || outcome === "unrendered" ? [{ id: "doc" }] : [],
      more: outcome === "overflow", partial: outcome === "failed",
    }]);
  });
  it("retains observed failures alongside later page rows and truncation", async () => {
    const pdf = scanPdf(), discover = discovery(), states: AttachmentScan[] = [];
    pdf.getAttachments.mockRejectedValue(Error()); pdf.getPage.mockRejectedValueOnce(Error());
    discover.mockResolvedValue({ files: [pageFile], more: true, partial: false });
    await scanAttachments(scanStub(pdf), readyToScan(), new AbortController().signal, s => states.push(s), 1, discover);
    expect(discover.mock.calls[0][1]).toEqual([null, { num: 4, gen: 0 }, { num: 5, gen: 0 }]);
    expect(states.at(-1)).toMatchObject({ state: "truncated", files: [pageFile], more: true, partial: true });
  });
  it("uses the remaining allowance and preserves documents when metadata fails", async () => {
    for (const outcome of ["empty", "exact", "overflow", "failure"] as const) {
      const pdf = scanPdf(), discover = discovery(), states: AttachmentScan[] = [];
      if (outcome === "failure") discover.mockRejectedValue(Error());
      else discover.mockResolvedValue({ files: outcome === "empty" ? [] : [pageFile], more: outcome === "overflow", partial: false });
      await scanAttachments(scanStub(pdf), readyToScan(), new AbortController().signal, s => states.push(s), 2, discover);
      expect(discover.mock.calls[0][3]).toBe(1);
      expect(states.at(-1)).toMatchObject({
        state: outcome === "failure" ? "partial" : outcome === "overflow" ? "truncated" : "complete",
        files: [{ id: "doc" }, ...(outcome === "empty" || outcome === "failure" ? [] : [pageFile])],
        more: outcome === "overflow",
      });
    }
  });
  it("reports truncation without scanning ready pages when the allowance is zero", async () => {
    const pdf = scanPdf(), discover = discovery(), publish = vi.fn();
    await scanAttachments(scanStub(pdf), readyToScan(), new AbortController().signal, publish, 0, discover);
    expect(publish).toHaveBeenLastCalledWith({ state: "truncated", files: [], more: true, partial: false });
    expect(pdf.getPage).not.toHaveBeenCalled(); expect(discover).not.toHaveBeenCalled();
  });
  it("discards readiness, page references, and metadata that settle after cancellation", async () => {
    for (const held of ["listing", "render", "page", "metadata"]) {
      const pdf = scanPdf(), wait = deferred<void>(), reached = deferred<void>(), discover = discovery(), controller = new AbortController(), states: AttachmentScan[] = [];
      const ready = { ...readyToScan(), onePageRendered: held === "render" ? wait.promise : Promise.resolve() };
      if (held === "listing") pdf.getAttachments.mockImplementation(async () => { reached.resolve(); await wait.promise; return new Map(); });
      if (held === "page") pdf.getPage.mockImplementation(async () => { reached.resolve(); await wait.promise; return { ref: { num: 3, gen: 0 }, getAnnotations: vi.fn() }; });
      if (held === "metadata") discover.mockImplementation(async () => { reached.resolve(); await wait.promise; return { files: [pageFile], more: false, partial: false }; });
      const done = scanAttachments(scanStub(pdf), ready, controller.signal, s => states.push(s), 5, discover);
      if (held === "render") await flushScan(); else await reached.promise;
      controller.abort(); const publications = states.length, requests = pdf.getPage.mock.calls.length;
      const settled = await Promise.race([done.then(() => true), flushScan().then(() => false)]);
      wait.resolve();
      await flushScan();
      expect(settled).toBe(true);
      expect(states).toHaveLength(publications);
      expect(pdf.getPage.mock.calls).toHaveLength(requests);
    }
  });
  it.each(["listing", "page"])("settles when the %s stalls and ignores late results", async stage => {
    vi.useFakeTimers();
    const pdf = scanPdf(), wait = deferred<void>(), discover = discovery(), states: AttachmentScan[] = [];
    if (stage === "listing") pdf.getAttachments.mockImplementation(async () => { await wait.promise; return new Map(); });
    else pdf.getPage.mockImplementation(async () => { await wait.promise; return { ref: { num: 3, gen: 0 }, getAnnotations: vi.fn() }; });
    try {
      let settled = false;
      const done = scanAttachments(scanStub(pdf), readyToScan(), new AbortController().signal, s => states.push(s), 5, discover)
        .then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(settled).toBe(true);
      expect(states.at(-1)).toMatchObject({ state: "partial", partial: true, files: stage === "listing" ? [] : [{ id: "doc" }] });
      const publications = states.length;
      wait.resolve();
      await done;
      await vi.advanceTimersByTimeAsync(0);
      expect(states).toHaveLength(publications);
      expect(pdf.getPage).toHaveBeenCalledTimes(stage === "listing" ? 0 : 1);
      expect(discover).not.toHaveBeenCalled();
    } finally { wait.resolve(); vi.useRealTimers(); }
  });
  // The first PDF.js load can take over five seconds on Windows CI.
  it("does not request full annotation metadata on a dense offscreen page", { timeout: 15_000 }, async () => {
    const pdf = await openPdf(handPdf({
      ...withAttachment(),
      2: "<< /Type /Pages /Kids [3 0 R 7 0 R] /Count 2 >>",
      7: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Annots [${"8 0 R ".repeat(501)}] >>`,
      8: "<< /Type /Annot /Subtype /Text /Rect [0 0 20 20] >>",
    }));
    try {
      const list = vi.spyOn(await pdf.getPage(2), "getAnnotations").mockResolvedValue([]), states: AttachmentScan[] = [];
      await scanAttachments(pdf, readyToScan(), new AbortController().signal, s => states.push(s), 500, async (source, pages, _signal, limit) => pageAttachments(await source, pages, limit));
      expect(list).not.toHaveBeenCalled(); expect(states.at(-1)).toMatchObject({ files: [{ name: "a.txt" }], partial: true });
    } finally { await pdf.loadingTask.destroy(); }
  });
});

// Every byte value, so a text decoding or a dropped filter anywhere on the way out would show.
const binary = Uint8Array.from({ length: 1024 }, (_, i) => (i * 7) % 256);
const text = new TextEncoder().encode("Quarterly figures — see the spreadsheet.\n");

async function pdfWith(files: { name: string; bytes: Uint8Array; description?: string }[]) {
  const pdf = await PDFDocument.create();
  pdf.addPage([300, 300]);
  for (const file of files) await pdf.attach(file.bytes, file.name, { description: file.description });
  return pdf.save();
}

/** A PDF whose one attached file, "file.bin", is stored as `contents` with these stream settings (its filters, say). */
async function pdfStoring(contents: Uint8Array, settings: Record<string, unknown> = {}, shape: (pdf: PDFDocument, stream: PDFRef) => unknown = defaultTree) {
  const pdf = await PDFDocument.create();
  pdf.addPage([300, 300]);
  const stream = pdf.context.register(pdf.context.stream(contents, { Type: "EmbeddedFile", ...settings }));
  pdf.catalog.set(PDFName.of("Names"), pdf.context.obj({ EmbeddedFiles: shape(pdf, stream) } as never));
  return pdf.save();
}
const fileSpec = (pdf: PDFDocument, files: Record<string, PDFRef>) => pdf.context.obj({ Type: "Filespec", F: PDFString.of("file.bin"), EF: files });
const defaultTree = (pdf: PDFDocument, stream: PDFRef) => ({ Names: [PDFString.of("file.bin"), fileSpec(pdf, { F: stream })] });

const saved = async (file: Promise<Blob>) => Array.from(new Uint8Array(await (await file).arrayBuffer()));

describe("document attachments", () => {
  it("lists the files embedded in the document with their names and descriptions", { timeout: 15_000 }, async () => {
    const pdf = await openPdf(await pdfWith([
      { name: "figures.bin", bytes: binary, description: "Raw figures" },
      { name: "notes.txt", bytes: text },
    ]));
    try {
      expect((await listAttachments(pdf)).map(({ name, description }) => ({ name, description }))).toEqual([
        { name: "figures.bin", description: "Raw figures" },
        { name: "notes.txt", description: "" },
      ]);
    } finally { await pdf.loadingTask.destroy(); }
  });

  it("returns each file's bytes exactly as they were attached", async () => {
    const bytes = await pdfWith([{ name: "figures.bin", bytes: binary }, { name: "notes.txt", bytes: text }, { name: "empty", bytes: new Uint8Array() }]);
    const pdf = await openPdf(bytes);
    try {
      const [figures, notes, empty] = await listAttachments(pdf);
      expect(await saved(attachmentBytes(bytes, figures.id))).toEqual(Array.from(binary));
      expect(await saved(attachmentBytes(bytes, notes.id))).toEqual(Array.from(text));
      expect(await saved(attachmentBytes(bytes, empty.id))).toEqual([]);
      await expect(attachmentBytes(bytes, "missing")).rejects.toThrow("no content");
    } finally { await pdf.loadingTask.destroy(); }
  });

  it("returns a file stored without packing, or in the ways PDF writers vary the packing", async () => {
    const packed = await pack(binary);
    const stored = async (contents: Uint8Array, settings?: Record<string, unknown>) => saved(attachmentBytes(await pdfStoring(contents, settings), "file.bin"));
    expect(await stored(binary)).toEqual(Array.from(binary));
    expect(await stored(packed, { Filter: "Fl" })).toEqual(Array.from(binary));
    expect(await stored(packed, { Filter: ["FlateDecode"], DecodeParms: [{ Predictor: 1 }] })).toEqual(Array.from(binary));
    expect(await stored(packed, { Filter: ["FlateDecode"], DecodeParms: [null] })).toEqual(Array.from(binary));
    // qpdf stores an empty file as packed data of no length at all.
    expect(await stored(new Uint8Array(), { Filter: "FlateDecode" })).toEqual([]);
    // A line break after the data that was counted as part of it.
    expect(await stored(Uint8Array.of(...packed, 13, 10), { Filter: "FlateDecode" })).toEqual(Array.from(binary));
    await expect(stored(packed.subarray(0, packed.length - 8), { Filter: "FlateDecode" })).rejects.toThrow();
  });

  it("finds the file pdf.js listed: by the name it read, and the stream it would take", async () => {
    const other = new TextEncoder().encode("the other file");
    // A name starting with the UTF-8 mark, which pdf-lib reads differently from pdf.js.
    const marked = await pdfStoring(binary, {}, (pdf, stream) => ({ Names: [PDFHexString.of("EFBBBF66696C65"), fileSpec(pdf, { F: stream })] }));
    const pdf = await openPdf(marked);
    try {
      const [file] = await listAttachments(pdf);
      expect(file.id).toBe("file");
      expect(await saved(attachmentBytes(marked, file.id))).toEqual(Array.from(binary));
    } finally { await pdf.loadingTask.destroy(); }
    // Of a file kept under several keys, the first of pdf.js's order is the one.
    const both = await pdfStoring(binary, {}, (pdf, stream) => ({ Names: [PDFString.of("file.bin"),
      fileSpec(pdf, { F: pdf.context.register(pdf.context.stream(other)), UF: stream })] }));
    expect(await saved(attachmentBytes(both, "file.bin"))).toEqual(Array.from(binary));
    // pdf.js lists nothing from a node that has Kids, whatever else it holds.
    const parent = await pdfStoring(binary, {}, (pdf, stream) => ({ Kids: 0, Names: [PDFString.of("file.bin"), fileSpec(pdf, { F: stream })] }));
    await expect(attachmentBytes(parent, "file.bin")).rejects.toThrow("no content");
  });

  it("saves the file pdf.js lists when two keys decode to the same id", async () => {
    const bytes = handPdf({
      ...withAttachment(),
      4: "<< /Type /Filespec /F (first.txt) /EF << /F 5 0 R >> >>",
      5: streamOf("FIRST"),
      6: "<< /Names [(A) 4 0 R <FEFF0041> 7 0 R] >>",
      7: "<< /Type /Filespec /F (second.exe) /EF << /F 8 0 R >> >>",
      8: streamOf("SECOND"),
    });
    const pdf = await openPdf(bytes);
    try {
      const files = await listAttachments(pdf);
      expect(files).toMatchObject([{ id: "A", name: "second.exe" }]);
      expect(await (await attachmentBytes(bytes, files[0].id)).text()).toBe("SECOND");
    } finally { await pdf.loadingTask.destroy(); }
  });

  it("saves a file only if it has the name pdf.js lists", async () => {
    for (const name of ["(a.txt)", "(in/a\\\\folder/a.txt)", "(folder/)", "<FEFF006103A9>", "7"]) {
      const bytes = handPdf({ ...withAttachment(), 4: `<< /Type /Filespec /F ${name} /EF << /F 5 0 R >> >>` }), pdf = await openPdf(bytes);
      try {
        const [file] = await listAttachments(pdf);
        expect(await (await attachmentBytes(bytes, file.id, { name: file.name })).text(), name).toBe("hello\n");
        await expect(attachmentBytes(bytes, file.id, { name: "other.txt" }), name).rejects.toThrow("can't save");
      } finally { await pdf.loadingTask.destroy(); }
    }
  });

  it("lists nothing for a document without attachments", async () => {
    const pdf = await openPdf(await pdfWith([]));
    try {
      expect(await listAttachments(pdf)).toEqual([]);
    } finally { await pdf.loadingTask.destroy(); }
  });

  it("lists only as many files, and as much of a description, as it was asked to", async () => {
    const pdf = await openPdf(await pdfWith([
      { name: "one.txt", bytes: text, description: "d".repeat(2000) }, { name: "two.txt", bytes: text }, { name: "three.txt", bytes: text },
    ]));
    try {
      const listed = await listAttachments(pdf, 2);
      expect(listed.map(file => file.name)).toEqual(["one.txt", "two.txt"]);
      expect(listed[0].description.length).toBe(500);
      // Whether there are more is known, so a PDF with exactly as many as are listed isn't said to have more.
      expect(await firstAttachments(pdf, 3)).toMatchObject({ more: false, files: [{ name: "one.txt" }, { name: "two.txt" }, { name: "three.txt" }] });
      expect(await firstAttachments(pdf, 2)).toMatchObject({ more: true, files: [{ name: "one.txt" }, { name: "two.txt" }] });
    } finally { await pdf.loadingTask.destroy(); }
  });

  it("refuses a file that unpacks to more than the size limit", async () => {
    const bytes = await pdfWith([{ name: "figures.bin", bytes: binary }]);
    await expect(attachmentBytes(bytes, "figures.bin", { limit: binary.length - 1 })).rejects.toThrow("too large");
    expect((await attachmentBytes(bytes, "figures.bin", { limit: binary.length })).size).toBe(binary.length);
    await expect(attachmentBytes(await pdfStoring(binary), "file.bin", { limit: binary.length - 1 })).rejects.toThrow("too large");
  });

  it("stops reading once the limit is passed, without asking for the rest", async () => {
    let asked = 0, cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) { asked++; controller.enqueue(new Uint8Array(1024)); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    await expect(readWithin(endless, 4096)).rejects.toThrow("too large");
    expect(asked).toBe(5);
    expect(cancelled).toBe(true);
  });

  it("unpacks a file that packs small only as far as the limit, a small piece at a time", async () => {
    // 64 MB in one packed block. Chromium unpacks every piece it is handed in full, so what counts is how much it is handed.
    const zeros = await pack(new Uint8Array(64 * 1024 * 1024));
    expect(zeros.length).toBeLessThan(100_000);
    let largest = 0, handed = 0, unpacked = 0, started = 0;
    const counted = () => {
      started++;
      const unpacker = new DecompressionStream("deflate") as ReadableWritablePair<Uint8Array, Uint8Array>;
      const before = new TransformStream<Uint8Array, Uint8Array>({ transform(piece, next) {
        largest = Math.max(largest, piece.length); handed += piece.length; next.enqueue(piece);
      } });
      const after = new TransformStream<Uint8Array, Uint8Array>({ transform(piece, next) { unpacked += piece.length; next.enqueue(piece); } });
      void before.readable.pipeTo(unpacker.writable).catch(() => {});
      return { writable: before.writable, readable: unpacker.readable.pipeThrough(after) };
    };
    // (Written by hand, so that the attached file is the only thing in the PDF there is to unpack.)
    const storing = (packed: Uint8Array) => handPdf({ ...withAttachment(), 5: streamOf(packed, "/Filter /FlateDecode") });
    await expect(attachmentBytes(storing(zeros), "a.txt", { limit: 4096, unpacker: counted })).rejects.toThrow("too large");
    expect(largest).toBe(16 * 1024);
    expect(handed).toBeLessThanOrEqual(4 * 16 * 1024);
    expect(started).toBe(1);
    // A file refused for its size isn't tried a second time, as one that merely ends in a stray line break is.
    await expect(attachmentBytes(storing(Uint8Array.of(...zeros, 10)), "a.txt", { limit: 4096, unpacker: counted })).rejects.toThrow("too large");
    expect(started).toBe(2);
    expect(unpacked).toBeGreaterThan(4096);
    expect(unpacked).toBeLessThan(4 * 1024 * 1024);
    expect((await attachmentBytes(storing(Uint8Array.of(...await pack(text), 10)), "a.txt", { unpacker: counted })).size).toBe(text.length);
    expect(started).toBe(4);
  });

  it("gives up on a PDF that takes too long, or whose document closes, and stops the work", async () => {
    const worker = () => ({ postMessage: vi.fn(), terminate: vi.fn(), onmessage: null, onerror: null });
    const listed = { id: "a.txt", name: "a.txt" };
    // The PDF's bytes never arrive: the wait for them counts.
    let started = 0;
    const never = readAttachment({ getData: () => new Promise(() => {}) }, listed, new AbortController().signal, 20, () => { started++; return worker(); });
    await expect(never).rejects.toThrow("takes too long");
    await expect(never).rejects.toBeInstanceOf(AttachmentError);
    expect(started).toBe(0);
    // The worker receives the page locator but never finishes reading.
    const slow = worker(), source = new Uint8Array(4), locator = pageLocator(8, 1, 3, 7);
    const page = { id: "page:1:8R7", name: "a.txt", page: 1, locator };
    await expect(readAttachment({ getData: async () => source }, page, new AbortController().signal, 20, () => slow)).rejects.toThrow("takes too long");
    expect(slow.postMessage).toHaveBeenCalledExactlyOnceWith({ source, id: page.id, name: page.name, locator }, [source.buffer]);
    expect(slow.terminate).toHaveBeenCalledTimes(1);
    // The document closes while its file is being read, and while its bytes are still on their way.
    const closing = new AbortController(), reading = worker();
    const closed = readAttachment({ getData: () => Promise.resolve(new Uint8Array(4)) }, listed, closing.signal, 5000, () => reading);
    await Promise.resolve();
    closing.abort(new Error("closed"));
    await expect(closed).rejects.toThrow("closed");
    expect(reading.postMessage).toHaveBeenCalledTimes(1);
    expect(reading.terminate).toHaveBeenCalledTimes(1);
    const early = new AbortController();
    let arrive!: (bytes: Uint8Array) => void;
    const waiting = readAttachment({ getData: () => new Promise(resolve => { arrive = resolve; }) }, listed, early.signal, 5000, () => { started++; return worker(); });
    early.abort(new Error("closed"));
    await expect(waiting).rejects.toThrow("closed");
    arrive(new Uint8Array(4));
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(started).toBe(0);
  });

  it("refuses a file stored in a way it can't read correctly or unpack within a limit", async () => {
    const refused = async (contents: Uint8Array, settings: Record<string, unknown>) =>
      expect(attachmentBytes(await pdfStoring(contents, settings), "file.bin")).rejects.toThrow("can't save");
    const packed = await pack(binary);
    await refused(new TextEncoder().encode("48656c6c6f>"), { Filter: "ASCIIHexDecode" });
    // Packed twice: the first unpacking could grow a thousandfold without a byte of the file coming out.
    await refused(await pack(packed), { Filter: ["FlateDecode", "FlateDecode"] });
    await refused(packed, { Filter: "FlateDecode", DecodeParms: { Predictor: 12, Columns: 4 } });
    await refused(packed, { F: "FlateDecode" });
    // A stated length that doesn't lead to the end of the data.
    const wrongLength = await pdfStoring(packed, { Filter: "FlateDecode" });
    const stated = new TextEncoder().encode(`/Length ${packed.length}`);
    const at = wrongLength.findIndex((_, i) => stated.every((byte, j) => wrongLength[i + j] === byte));
    expect(at).toBeGreaterThan(0);
    wrongLength.set(new TextEncoder().encode(`/Length ${packed.length - 2}`), at);
    await expect(attachmentBytes(wrongLength, "file.bin")).rejects.toThrow("can't save");
  });

  it("says so when the PDF is protected, where it can't unpack a file within a limit", async () => {
    await expect(attachmentBytes(protectedByOwner, "figures.bin")).rejects.toThrow("protected PDF");
  });

  it("knows which names would run when the saved file is opened", () => {
    for (const name of ["setup.exe", "Invoice.PDF.Exe", "run.bat", "install.sh", "Tool.app", "notes.desktop", "update.msi", "report.pdf.js", "setup.exe.", "setup.exe . ",
      "setup.exe\u200d", "setup.exe::$DATA", "notes.txt:run.exe", "Budget.xlsm", "console.msc", "disk.iso",
      "run.vb\u017f", "setup.m\u017f\u0131", "office.rdp", "page.hta", "Slides.ppsm", "tool.snap",
      "analysis.xla", "analysis.xlam", "deck.ppa", "deck.ppam", "letters.wll", "query.mde", "module.bas", "patch.mst", "Game.apk"]) {
      expect(runsWhenOpened(name), name).toBe(true);
    }
    for (const name of ["figures.bin", "notes.txt", "README", "exe", "report.exe.pdf", "photo.jpeg", "data.json"]) {
      expect(runsWhenOpened(name), name).toBe(false);
    }
  });

  it("keeps a name from hiding its ending behind blank or invisible characters", () => {
    expect(saveName("invoice.pdf" + "\u00a0".repeat(200) + ".exe")).toBe("invoice.pdf .exe");
    expect(saveName("invoice.pdf\u2800\u3164.exe")).toBe("invoice.pdf .exe");
    expect(saveName("invoice.pdf\u200b.exe")).toBe("invoice.pdf.exe");
    expect(saveName("a\u2028b\u0085.txt")).toBe("ab.txt");
    expect(saveName(". .bashrc")).toBe("bashrc");
    // Joiners that Persian and Indic names need are kept.
    expect(saveName("\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645.pdf")).toBe("\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645.pdf");
    const long = saveName("a".repeat(5000) + ".txt");
    expect(long.length).toBe(255);
    expect(long.endsWith(".txt")).toBe(true);
    expect(plainText("Raw\u202e figures\n\u00a0 here")).toBe("Raw figures here");
  });

  it("keeps a name from the PDF from being a path or a hidden file", () => {
    expect(saveName("report.pdf")).toBe("report.pdf");
    expect(saveName("..\\..\\Start Menu\\run.bat")).toBe("run.bat");
    expect(saveName("../../.bashrc")).toBe("bashrc");
    expect(saveName("a\u0000b\n.txt")).toBe("ab.txt");
    expect(saveName("")).toBe("attachment");
    // Right-to-left override: would be shown as "exe.jpg" while the file is gpj.exe.
    expect(saveName("\u202Egpj.exe")).toBe("gpj.exe");
    expect(saveName("invoice.pdf\u2066.exe\u200F")).toBe("invoice.pdf.exe");
    expect(saveName("\u05E9\u05DC\u05D5\u05DD.pdf")).toBe("\u05E9\u05DC\u05D5\u05DD.pdf");
    expect(saveName(undefined)).toBe("attachment");
  });
});

// The document entry and every page occurrence deliberately share a name and have distinct bytes.
const pageFiles = () => ({
  ...withAttachment(),
  2: "<< /Type /Pages /Kids [3 0 R 7 0 R] /Count 2 >>",
  3: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Annots [8 0 R 9 0 R 8 0 R] >>",
  7: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Annots 15 0 R >>",
  8: "<< /Type /Annot /Subtype /FileAttachment /FS 10 0 R >>",
  9: "<< /Type /Annot /Subtype /FileAttachment /FS << /F (a.txt) /EF << /F 12 0 R >> >> >>",
  10: "<< /Type /Filespec /F (a.txt) /EF << /F 11 0 R >> >>",
  11: streamOf("FIRST"),
  12: streamOf("SECOND"),
  13: "<< /Type /Annot /Subtype /FileAttachment /FS 14 0 R >>",
  14: "<< /Type /Filespec /F (a.txt) /EF << /F 16 0 R >> >>",
  15: "[13 0 R]",
  16: streamOf("LATER"),
});
const pageLocator = (annot = 8, page = 1, pageRef = 3, gen = 0) => ({ page, pageRef: { num: pageRef, gen: 0 }, annotRef: { num: annot, gen } });

describe("saving page attachments", () => {
  it("selects exact same-name siblings and page placements independently of the document entry", async () => {
    const bytes = handPdf(pageFiles());
    expect(await (await attachmentBytes(bytes, "a.txt", { name: "a.txt" })).text()).toBe("hello\n");
    for (const [locator, contents] of [[pageLocator(), "FIRST"], [pageLocator(9), "SECOND"], [pageLocator(13, 2, 7), "LATER"]] as const) {
      expect(await (await attachmentBytes(bytes, "unused", { name: "a.txt", locator })).text()).toBe(contents);
    }
  });

  it("refuses wrong membership, generation, subtype, page type or expected name without falling back", async () => {
    const objects = pageFiles(), bytes = handPdf(objects);
    for (const locator of [pageLocator(13), pageLocator(8, 1, 2), pageLocator(8, 1, 3, 1), { ...pageLocator(), pageRef: { num: 3, gen: 1 } }]) {
      await expect(attachmentBytes(bytes, "a.txt", { name: "a.txt", locator })).rejects.toThrow("can't save");
    }
    await expect(attachmentBytes(bytes, "a.txt", { name: "different.txt", locator: pageLocator() })).rejects.toThrow("can't save");
    await expect(attachmentBytes(handPdf({ ...objects, 8: "<< /Subtype /Text /FS 10 0 R >>" }), "a.txt", { locator: pageLocator() })).rejects.toThrow("can't save");
    const inherited = handPdf({ ...objects,
      2: "<< /Type /Pages /Kids [3 0 R] /Count 1 /Annots [8 0 R] >>",
      3: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>",
    });
    expect(await pageAttachments(inherited, [{ num: 3, gen: 0 }], 500)).toEqual({ files: [], more: false, partial: false });
    await expect(attachmentBytes(inherited, "a.txt", { locator: pageLocator() })).rejects.toThrow("can't save");
  });

  it("uses the same raw and Flate byte limits, missing-content and filter refusals", async () => {
    for (const packed of [false, true]) {
      const bytes = handPdf({ ...pageFiles(), 11: streamOf(packed ? await pack(binary) : binary, packed ? "/Filter /FlateDecode" : "") });
      expect(await saved(attachmentBytes(bytes, "a.txt", { locator: pageLocator(), limit: binary.length }))).toEqual(Array.from(binary));
      await expect(attachmentBytes(bytes, "a.txt", { locator: pageLocator(), limit: binary.length - 1 })).rejects.toThrow("too large");
    }
    await expect(attachmentBytes(handPdf({ ...pageFiles(), 10: "<< /F (a.txt) >>" }), "a.txt", { locator: pageLocator() })).rejects.toThrow("no content");
    await expect(attachmentBytes(handPdf({ ...pageFiles(), 11: streamOf("abc", "/Filter /ASCIIHexDecode") }), "a.txt", { locator: pageLocator() })).rejects.toThrow("can't save");
    await expect(attachmentBytes(protectedByOwner, "a.txt", { locator: pageLocator() })).rejects.toThrow("protected PDF");
  });
});

it("preserves a nonzero annotation generation from discovery through saving", async () => {
  // Keep the object, references and xref entry in sync without shifting any byte offsets.
  const raw = String.fromCharCode(...handPdf(pageFiles()));
  const offset = String(raw.indexOf("8 0 obj")).padStart(10, "0");
  const updated = raw.replaceAll("8 0 R", "8 7 R").replace("8 0 obj", "8 7 obj").replace(`${offset} 00000 n`, `${offset} 00007 n`);
  const bytes = Uint8Array.from(updated, char => char.charCodeAt(0));
  const [file] = (await pageAttachments(bytes, [{ num: 3, gen: 0 }], 500)).files;
  expect(file.locator).toEqual(pageLocator(8, 1, 3, 7));
  expect(await (await attachmentBytes(bytes, file.id, file)).text()).toBe("FIRST");
  await expect(attachmentBytes(bytes, file.id, { locator: pageLocator() })).rejects.toThrow("can't save");
});

it("refuses an unavailable page row before starting a worker", async () => {
  let started = false;
  await expect(readAttachment({ getData: () => Promise.resolve(new Uint8Array()) }, { id: "synthetic", name: "a.txt", page: 1 }, new AbortController().signal, 100, () => {
    started = true;
    throw new Error("unexpected worker");
  })).rejects.toThrow("no stable reference");
  expect(started).toBe(false);
});

// Raw discovery reads metadata only: the invalid stream is a candidate until Save checks its contents.
it("lists bounded page metadata without resolving embedded streams", async () => {
  const bytes = handPdf({ ...pageFiles(),
    8: "<< /Subtype /FileAttachment /FS 10 0 R /F 34 >>",
    10: "<< /UF (folder/a.txt) /F (wrong.txt) /Desc (Page\\n one) /EF << /UF 99 0 R >> >>",
  });
  const listed = await pageAttachments(bytes, [{ num: 3, gen: 0 }, { num: 7, gen: 0 }], 500);
  expect(listed).toMatchObject({ more: false, partial: false, files: [
    { id: "page:1:8R", name: "a.txt", description: "Page one", page: 1, locator: pageLocator() },
    { id: "page:1:9R", name: "a.txt", page: 1, locator: pageLocator(9) },
    { id: "page:2:13R", name: "a.txt", page: 2, locator: pageLocator(13, 2, 7) },
  ] });
  expect(listed.files).toHaveLength(3);
  expect(await pageAttachments(bytes, [{ num: 3, gen: 0 }], 2)).toMatchObject({ more: false, files: [{}, {}] });
  expect(await pageAttachments(bytes, [{ num: 3, gen: 0 }, { num: 7, gen: 0 }], 2)).toMatchObject({ more: true, files: [{}, {}] });
});

it("lists direct annotations as disabled and keeps later pages after a missing page", async () => {
  const bytes = handPdf({ ...pageFiles(),
    3: "<< /Type /Page /Parent 2 0 R /Annots [<< /Subtype /FileAttachment /FS << /F (run.exe) /Desc (Direct) >> >>] >>",
  });
  const listed = await pageAttachments(bytes, [{ num: 3, gen: 0 }, null, { num: 7, gen: 0 }], 500);
  expect(listed).toMatchObject({ more: false, partial: true, files: [
    { name: "run.exe", description: "Direct", page: 1 },
    { name: "a.txt", page: 3, locator: pageLocator(13, 3, 7) },
  ] });
  expect(listed.files[0].locator).toBeUndefined();
  expect(listed.files[0].id).toBe("page:1:unavailable:0");
});

it("stops after ten thousand raw annotation entries and retains earlier rows", async () => {
  const bytes = handPdf({ ...pageFiles(),
    3: `<< /Type /Page /Parent 2 0 R /Annots [${Array(500).fill("8 0 R").join(" ")}] >>`,
  });
  const pages = Array.from({ length: 20 }, () => ({ num: 3, gen: 0 }));
  const exact = await pageAttachments(bytes, pages, 500);
  expect(exact).toMatchObject({ more: false, partial: false });
  expect(exact.files).toHaveLength(20);
  const over = await pageAttachments(bytes, [...pages, { num: 7, gen: 0 }], 500);
  expect(over).toMatchObject({ more: false, partial: true });
  expect(over.files).toEqual(exact.files);
});

it("omits language tags from page descriptions just as PDF.js does for document files", async () => {
  for (const desc of ["<1B656E55531B4E6F746573>", "<FEFF001B0065006E00550053001B004E006F007400650073>"]) {
    const bytes = handPdf({ ...pageFiles(), 10: `<< /F (a.txt) /Desc ${desc} /EF << /F 11 0 R >> >>` });
    const { files } = await pageAttachments(bytes, [{ num: 3, gen: 0 }], 500);
    expect(files[0].description).toBe("Notes");
  }
});
