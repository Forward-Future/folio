import type { PDFDocumentProxy } from "pdfjs-dist";
import { Dict, LIMITS, Name, PdfReader, pdfText, Ref, Refusal, Stream, type Value } from "./attachmentReader";
import { MAX_PDF_BYTES } from "./pdfInput";

type ObjectRef = { num: number; gen: number };
export type PageLocator = { page: number; pageRef: ObjectRef; annotRef: ObjectRef };

export interface Attachment {
  /** The document name-tree key, or a source-prefixed page row key. */
  id: string;
  name: string;
  description: string;
  locator?: PageLocator;
  /** A page row without a stable locator cannot be saved. */
  page?: number;
}

// A PDF of a few kilobytes can name hundreds of thousands of files. These keep the list one a reader can use.
export const MAX_ATTACHMENTS = 500;
const MAX_NAME = 255;
const MAX_DESCRIPTION = 500;

/** The files embedded in the document itself, in the order the PDF lists them. Files attached to a page as an
 *  annotation aren't included. */
export async function listAttachments(pdf: Pick<PDFDocumentProxy, "getAttachments">, limit = MAX_ATTACHMENTS): Promise<Attachment[]> {
  const files = await pdf.getAttachments();
  const listed: Attachment[] = [];
  for (const [id, file] of files ?? []) {
    if (listed.length === limit) break;
    listed.push({ id, name: saveName(file.filename), description: plainText(file.description || "").slice(0, MAX_DESCRIPTION) });
  }
  return listed;
}

/** The first `limit` of the PDF's files, and whether it has more than those. */
export async function firstAttachments(pdf: Pick<PDFDocumentProxy, "getAttachments">, limit = MAX_ATTACHMENTS) {
  const files = await listAttachments(pdf, limit + 1);
  return { files: files.slice(0, limit), more: files.length > limit };
}

function validAttachmentRef(ref: ObjectRef | null | undefined): ref is ObjectRef {
  return !!ref && Number.isSafeInteger(ref.num) && ref.num > 0 && Number.isSafeInteger(ref.gen) && ref.gen >= 0 && ref.gen <= 65535;
}

export type AttachmentReady = { onePageRendered: Promise<unknown>; pagesPromise: Promise<unknown>; skipPageScan?: boolean };
export type AttachmentScan = { files: Attachment[]; more: boolean; partial: boolean; state: "pending" | "scanning" | "complete" | "partial" | "truncated" };

type Source = Pick<PDFDocumentProxy, "getData">;
type AttachmentWork = { loading?: Promise<Uint8Array>; discovery?: AbortController; saving?: Promise<Blob> };
const active = new WeakMap<Source, AttachmentWork>();

function workFor(pdf: Source) {
  let work = active.get(pdf);
  if (!work) active.set(pdf, work = {});
  return work;
}

// PDF.js cannot cancel getData(). Hand an outstanding request to Save, but never cache a transferred buffer.
function sourceBytes(pdf: Source, work: AttachmentWork) {
  if (!work.loading) {
    work.loading = pdf.getData();
    const clear = () => { work.loading = undefined; };
    work.loading.then(clear, clear);
  }
  return work.loading;
}

/** PDF.js supplies the page order. Asking it for annotations would eagerly parse every entry before we can limit work. */
export async function scanAttachments(pdf: Pick<PDFDocumentProxy, "getAttachments" | "getPage" | "getData" | "numPages">,
  ready: AttachmentReady | undefined, signal: AbortSignal, publish: (scan: AttachmentScan) => void, limit = MAX_ATTACHMENTS,
  discover = discoverPages) {
  if (signal.aborted) return;
  let files: Attachment[] = [], more = false, partial = false;
  const report = (state: AttachmentScan["state"]) => {
    if (!signal.aborted) publish({ files, more, partial, state });
  };
  // A successful pagesPromise does not mean anything has painted. Its rejection can leave the render pending.
  const rendered = new Promise<boolean>(resolve => {
    if (!ready?.onePageRendered) return resolve(false);
    ready.onePageRendered.then(() => resolve(true), () => resolve(false));
    ready.pagesPromise.catch(() => resolve(false));
  });
  const timeout = new AbortController();
  const stop = AbortSignal.any([signal, timeout.signal]);
  const deadline = () => setTimeout(() => timeout.abort(), 30_000);
  let timer = deadline();
  const scan = async () => {
    try { ({ files, more } = await firstAttachments(pdf, limit)); }
    catch { partial = true; }
    if (stop.aborted) return;
    clearTimeout(timer); // Waiting for the viewer to paint a hidden tab is not scan work.
    if (more) return report("truncated");
    // The page reader cannot open encrypted PDFs, but PDF.js can still list document attachments.
    if (ready?.skipPageScan) return report(partial ? "partial" : "complete");
    report("pending");
    const canScan = await rendered;
    if (stop.aborted) return;
    if (!canScan) { partial = true; return report("partial"); }
    report("scanning");
    timer = deadline();
    const pages: (ObjectRef | null)[] = [];
    for (let n = 1; n <= pdf.numPages; n++) {
      if (stop.aborted) return;
      try { pages.push((await pdf.getPage(n)).ref); }
      catch { pages.push(null); partial = true; }
    }
    if (stop.aborted) return;
    const work = workFor(pdf);
    while (!stop.aborted) {
      if (work.saving) {
        clearTimeout(timer);
        await work.saving.catch(() => {}); // Resume after either a successful or a refused save.
        if (stop.aborted) return;
        timer = deadline();
        continue;
      }
      const attempt = work.discovery = new AbortController();
      try {
        const found = await discover(sourceBytes(pdf, work), pages, AbortSignal.any([stop, attempt.signal]), limit - files.length);
        if (stop.aborted) return;
        files = files.concat(found.files);
        more = found.more;
        partial ||= found.partial;
        return report(more ? "truncated" : partial ? "partial" : "complete");
      } catch (error) {
        if (!attempt.signal.aborted) throw error;
      } finally {
        if (work.discovery === attempt) work.discovery = undefined;
      }
    }
  };
  // PDF.js requests may never settle after a tab closes. Race the whole scan so we keep just one abort listener.
  let finish!: () => void;
  const stopped = new Promise<void>(resolve => { finish = resolve; });
  stop.addEventListener("abort", finish, { once: true });
  try {
    await Promise.race([scan(), stopped]);
    if (timeout.signal.aborted) { partial = true; report("partial"); }
  } catch {
    partial = true;
    report("partial");
  } finally {
    clearTimeout(timer);
    stop.removeEventListener("abort", finish);
  }
}

// Endings that Windows, macOS or Linux run, install, mount or follow when the saved file is opened, rather than show.
// The first list is the one Outlook won't deliver ("Blocked attachments in Outlook", support.microsoft.com), whole, so
// that it can be checked against its source. The second adds newer Windows installers and the Office files and add-ins
// made to carry macros; the everyday Office files (doc, xls, dot), which may carry one too, are not here, or the
// question would lose its meaning. The third is what macOS and Linux run.
const RUNNABLE = new Set([
  "ade adp apk app appcontent-ms application appref-ms appx asp aspx asx bas bat bgi cab cdxml cer chm cmd cnt com cpl "
  + "crt csh der diagcab exe fxp gadget grp hlp hpj hta htc img inf ins iso isp its jar jnlp js jse ksh library-ms lnk mad "
  + "maf mag mam maq mar mas mat mau mav maw mcf mda mdb mde mdt mdw mdz msc mht mhtml msh msh1 msh2 mshxml msh1xml msh2xml "
  + "msi msp mst msu ops osd pcd pif pl plg prf prg printerexport ps1 ps1xml ps2 ps2xml psc1 psc2 psd1 psdm1 pssc pst py "
  + "pyc pyo pyw pyz pyzw reg scf scr sct search-ms settingcontent-ms shb shs theme tmp udl url vb vbe vbp vbs vhd vhdx "
  + "vsmacros vsw webpnp website ws wsb wsc wsf wsh xbap xll xnk",
  "msix msixbundle appxbundle appinstaller ppkg psm1 ocx dll sys job vsix vsto themepack rdp docm dotm xlsm xltm xlam xla "
  + "pptm potm ppsm ppam ppa sldm wll iqy slk",
  "command dmg sparseimage pkg mpkg scpt scptd applescript osax workflow action terminal tool webloc inetloc fileloc "
  + "mobileconfig prefpane sh bash zsh fish run appimage deb rpm snap flatpakref desktop rb php",
].join(" ").split(" "));

/**
 * Whether opening the saved file could run it. Windows drops dots and spaces after the ending, reads what follows a
 * colon as a second name for the same file, and ignores case (which takes ſ for s, and ı for i), so none of those
 * hides the ending.
 */
export function runsWhenOpened(name: string) {
  return [name, name.split(":")[0]].some((name) => {
    const ending = /\.([^.]+)$/.exec(name.replace(/[. ‌‍]+$/, ""))?.[1].toUpperCase().toLowerCase();
    return !!ending && RUNNABLE.has(ending);
  });
}

const UNPACK_STEP = 16 * 1024;

/** A problem saving an attachment, worded for the reader. */
export class AttachmentError extends Error {}

/** What `stream` delivers, in the pieces it came in, as long as it is no more than `limit` bytes: past that, reading stops and nothing more is asked for. */
async function partsWithin(stream: ReadableStream<Uint8Array>, limit: number) {
  const reader = stream.getReader(), parts: Uint8Array<ArrayBuffer>[] = [];
  for (let size = 0;;) {
    const { done, value } = await reader.read();
    if (done) return parts;
    if ((size += value.length) > limit) {
      void reader.cancel().catch(() => {});
      throw new AttachmentError("This attachment is too large to save.");
    }
    parts.push(value as Uint8Array<ArrayBuffer>);
  }
}

export async function readWithin(stream: ReadableStream<Uint8Array>, limit: number) {
  return new Blob(await partsWithin(stream, limit));
}

type Unpacker = () => ReadableWritablePair<Uint8Array, Uint8Array>;

/**
 * Flate data unpacked, as long as it comes to no more than `limit` bytes. Chromium unpacks all of a piece it is given
 * before anyone can count the result, and a piece can grow a thousandfold, so the pieces are kept small.
 */
async function unpackWithin(packed: Uint8Array, limit: number, unpacker: Unpacker) {
  const unpack = (data: Uint8Array) => {
    let at = 0;
    const pieces = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (at < data.length) controller.enqueue(data.subarray(at, at += UNPACK_STEP));
        else controller.close();
      },
    }, { highWaterMark: 0 });
    return partsWithin(pieces.pipeThrough(unpacker()), limit);
  };
  try {
    return await unpack(packed);
  } catch (error) {
    // Some writers count the line break after the data as part of it, which the browser's unpacker won't have.
    const end = packed.length - (packed.at(-1) === 10 ? (packed.at(-2) === 13 ? 2 : 1) : packed.at(-1) === 13 ? 1 : 0);
    if (error instanceof AttachmentError || end === packed.length) throw error;
    return unpack(packed.subarray(0, end));
  }
}

const REFUSALS = {
  limit: "This PDF is too large for Folio to save its attached files.",
  // (Reading a protected file would mean handing it to pdf.js, which unpacks an attachment without a limit.)
  protected: "Folio can't save files attached to a protected PDF.",
  unreadable: "This attachment is stored in a way Folio can't save.",
};

const DEFAULT_UNPACKER = (() => new DecompressionStream("deflate")) as Unpacker;
// Count all entries before following references, including repeats and annotations unrelated to files.
const MAX_PAGE_ANNOTATIONS = 500;
const MAX_DISCOVERY_ANNOTATIONS = 10_000;

function attachmentReader(source: Uint8Array, unpacker: Unpacker = DEFAULT_UNPACKER, limits = LIMITS) {
  return new PdfReader(source, async (packed, room) => {
    try {
      return new Uint8Array(await new Blob(await unpackWithin(packed, room, unpacker)).arrayBuffer());
    } catch (error) {
      throw error instanceof AttachmentError ? new Refusal("limit") : error;
    }
  }, limits);
}

function platformValue(reader: PdfReader, value: Value) {
  if (!(value instanceof Dict)) return;
  const key = ["UF", "F", "Unix", "Mac", "DOS"].find(key => value.get(key) !== undefined);
  return key ? reader.get(value, key) : undefined;
}

async function specificationName(reader: PdfReader, spec: Value) {
  const own = await platformValue(reader, spec), file = typeof own === "string" ? pdfText(own).split(/[\\/]/).pop() : "";
  return saveName(file || "unnamed");
}

async function ownAnnotations(reader: PdfReader, pageRef: ObjectRef) {
  if (!validAttachmentRef(pageRef)) throw new Refusal("unreadable");
  const page = await reader.resolve(new Ref(pageRef.num, pageRef.gen));
  if (!(page instanceof Dict)) throw new Refusal("unreadable");
  const type = await reader.get(page, "Type");
  if (!(type instanceof Name) || type.name !== "Page") throw new Refusal("unreadable");
  const annots = await reader.get(page, "Annots");
  if (annots === undefined || annots === null) return [];
  if (!Array.isArray(annots)) throw new Refusal("unreadable");
  return annots;
}

/** Page metadata only. Embedded streams are deliberately left unresolved until Save. */
export async function pageAttachments(source: Uint8Array, pages: (ObjectRef | null)[], limit: number): Promise<Omit<AttachmentScan, "state">> {
  const reader = attachmentReader(source), files: Attachment[] = [];
  let partial = false, examined = 0;
  try {
    await reader.open();
    for (const [index, pageRef] of pages.entries()) {
      if (!pageRef) { partial = true; continue; }
      try {
        const annots = await ownAnnotations(reader, pageRef);
        examined += annots.length;
        if (examined > MAX_DISCOVERY_ANNOTATIONS) { partial = true; break; }
        if (annots.length > MAX_PAGE_ANNOTATIONS) { partial = true; continue; }
        const seen = new Set<string>();
        for (const [occurrence, value] of annots.entries()) {
          const annotRef = value instanceof Ref ? { num: value.num, gen: value.gen } : undefined;
          const id = annotRef ? `${annotRef.num}R${annotRef.gen || ""}` : `unavailable:${occurrence}`;
          if (seen.has(id)) continue;
          seen.add(id);
          try {
            const annotation = await reader.resolve(value);
            if (!(annotation instanceof Dict)) continue;
            const subtype = await reader.get(annotation, "Subtype");
            if (!(subtype instanceof Name) || subtype.name !== "FileAttachment") continue;
            if (files.length === limit) return { files, more: true, partial };
            const spec = await reader.get(annotation, "FS"), description = spec instanceof Dict ? await reader.get(spec, "Desc") : undefined;
            files.push({ id: `page:${index + 1}:${id}`, page: index + 1,
              locator: annotRef ? { page: index + 1, pageRef, annotRef } : undefined,
              name: await specificationName(reader, spec),
              description: plainText(typeof description === "string" ? pdfText(description, "description") : "").slice(0, MAX_DESCRIPTION) });
          } catch (error) {
            if (error instanceof Refusal && error.why !== "unreadable") throw error;
            partial = true;
          }
        }
      } catch (error) {
        if (error instanceof Refusal && error.why !== "unreadable") throw error;
        partial = true;
      }
    }
  } catch { partial = true; }
  return { files, more: false, partial };
}

async function pageSpecification(reader: PdfReader, locator: PageLocator) {
  if (!Number.isSafeInteger(locator.page) || locator.page < 1 || !validAttachmentRef(locator.annotRef)) throw new Refusal("unreadable");
  const annots = await ownAnnotations(reader, locator.pageRef), target = new Ref(locator.annotRef.num, locator.annotRef.gen);
  if (!annots.some(item => item instanceof Ref && item.num === target.num && item.gen === target.gen)) throw new Refusal("unreadable");
  const annotation = await reader.resolve(target);
  const subtype = annotation instanceof Dict ? await reader.get(annotation, "Subtype") : undefined;
  if (!(annotation instanceof Dict) || !(subtype instanceof Name) || subtype.name !== "FileAttachment") throw new Refusal("unreadable");
  return reader.get(annotation, "FS");
}

async function documentSpecification(reader: PdfReader, id: string) {
  // The same walk as pdf.js, whose list gave us `id`: a node with Kids has no entries of its own, an entry written
  // twice keeps its first place and its last file. If different keys decode to the same id, pdf.js lists the last match.
  const root = await reader.get(reader.trailer, "Root"), names = root instanceof Dict ? await reader.get(root, "Names") : undefined;
  const entries = new Map<Value, Value>();
  if (names instanceof Dict && names.get("EmbeddedFiles") !== undefined) {
    const nodes = [names.get("EmbeddedFiles")], seen = new Set<string>();
    for (const node of nodes) {
      if (node instanceof Ref && seen.size === seen.add(`${node.num} ${node.gen}`).size) throw new Refusal("unreadable");
      const dict = await reader.resolve(node);
      if (!(dict instanceof Dict)) continue;
      const kids = dict.get("Kids") !== undefined, list = await reader.get(dict, kids ? "Kids" : "Names");
      if (!Array.isArray(list)) continue;
      if (kids) nodes.push(...list);
      else for (let i = 0; i < list.length; i += 2) entries.set(await reader.resolve(list[i]), list[i + 1]);
    }
  }
  let match: Value;
  for (const [key, value] of entries) {
    // (pdf.js makes a name of anything, in its own way; all that PDF writers put here is a string.)
    if (typeof key !== "string") throw new Refusal("unreadable");
    if (pdfText(key) === id) match = value;
  }
  return reader.resolve(match);
}

/**
 * The attached file exactly as it was embedded, read from the PDF's own bytes. A few hundred bytes can unpack to
 * gigabytes, and pdf.js unpacks a whole file before its size can be checked. A PDF library, for its part, reads every
 * object in the file to find one, which a small file can make cost gigabytes too. So only the objects that lead to the
 * attachment are read (`PdfReader`, which counts what it uses against `limits`), and the browser unpacks the file a
 * small piece at a time until `limit`. A file whose name isn't `name`, the one listed, is refused: pdf.js can repair a
 * damaged PDF and list another file than the one found here. The app does this in a worker (`readAttachment`).
 */
export async function attachmentBytes(source: Uint8Array, id: string, { name = undefined as string | undefined, locator = undefined as PageLocator | undefined, limit = MAX_PDF_BYTES, limits = LIMITS,
  unpacker = DEFAULT_UNPACKER, spent = (_used: PdfReader["used"]) => {} } = {}) {
  const reader = attachmentReader(source, unpacker, limits);
  try {
    await reader.open();

    const spec = locator === undefined ? await documentSpecification(reader, id) : await pageSpecification(reader, locator);
    if (name !== undefined && await specificationName(reader, spec) !== name) throw new Refusal("unreadable");
    const stream = await platformValue(reader, spec instanceof Dict ? await reader.get(spec, "EF") : undefined);
    if (!(stream instanceof Stream)) throw new AttachmentError("This attachment has no content.");

    // Only what PDF writers do with attached files is read: the bytes as they are, or packed once with Flate.
    const { packed, predictor } = await reader.packing(stream), contents = await reader.contents(stream);
    if (predictor > 1) throw new Refusal("unreadable");
    if (!packed || !contents.length) {
      if (contents.length > limit) throw new AttachmentError("This attachment is too large to save.");
      return new Blob([contents as Uint8Array<ArrayBuffer>]);
    }
    return new Blob(await unpackWithin(contents, limit, unpacker));
  } catch (error) {
    throw error instanceof Refusal ? new AttachmentError(REFUSALS[error.why]) : error;
  } finally {
    spent(reader.used);
  }
}

type ReadingWorker = Pick<Worker, "postMessage" | "terminate" | "onmessage" | "onerror">;

function discoverPages(source: Promise<Uint8Array>, pages: (ObjectRef | null)[], signal: AbortSignal, limit: number) {
  return inWorker<Omit<AttachmentScan, "state">>(source, { pages, limit }, signal);
}

export async function readAttachment(pdf: Source, { id, name, locator, page }: Pick<Attachment, "id" | "name" | "locator" | "page">,
  signal: AbortSignal, patience = 30_000, start?: () => ReadingWorker) {
  signal.throwIfAborted();
  if (page !== undefined && !locator) throw new AttachmentError("This page attachment has no stable reference to save.");
  const work = workFor(pdf);
  // Stop the metadata worker synchronously before requesting another copy of the PDF.
  work.discovery?.abort();
  try {
    work.saving = inWorker<Blob>(sourceBytes(pdf, work), { id, name, locator }, signal, patience, start);
    return await work.saving;
  } finally {
    work.saving = undefined;
  }
}

export type AttachmentRequest = { pages: (ObjectRef | null)[]; limit: number } | { id: string; name: string; locator?: PageLocator };

// The worker's time budget includes waiting for the original bytes, which may never arrive if the document closes.
function inWorker<T>(source: Promise<Uint8Array>, request: AttachmentRequest, signal: AbortSignal, patience = 30_000,
  start = (): ReadingWorker => new Worker(new URL("./attachments.worker.ts", import.meta.url), { type: "module" })) {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    let worker: ReadingWorker | undefined, settled = false;
    const settle = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      worker?.terminate();
      clearTimeout(timer);
      signal.removeEventListener("abort", abandon);
      outcome();
    };
    const failed = () => settle(() => reject(new Error("Couldn't read the attachment.")));
    const abandon = () => settle(() => reject(signal.reason));
    const timer = setTimeout(() => settle(() => reject(new AttachmentError("This PDF takes too long to read for Folio to save its attached files."))), patience);
    signal.addEventListener("abort", abandon);
    source.then(bytes => {
      if (settled) return;
      worker = start();
      worker.onmessage = ({ data }: MessageEvent<{ result: T } | { error: string | null }>) => settle(() =>
        "result" in data ? resolve(data.result) : reject(data.error ? new AttachmentError(data.error) : new Error("Couldn't read the attachment.")));
      worker.onerror = failed;
      worker.postMessage({ source: bytes, ...request }, [bytes.buffer as ArrayBuffer]);
    }).catch(failed);
  });
}

export function plainText(text: string) {
  return text.replace(/[\p{Cc}\p{Zl}\p{Zp}]|(?![\u200c\u200d])\p{Cf}/gu, "")
    .replace(/[\p{Zs}\u115f\u1160\u2800\u3164\uffa0]+/gu, " ").trim();
}

/** A plain file name to show and to offer to save under: no folders, not hidden, and not too long for a file system. */
export function saveName(name: string | undefined) {
  let plain = plainText((name ?? "").replace(/\\/g, "/")).split("/").pop()!;
  while (/^[. ]/.test(plain)) plain = plain.slice(1);
  if (plain.length > MAX_NAME) {
    const ending = /\.[^.]{1,16}$/.exec(plain)?.[0] ?? "";
    plain = plain.slice(0, MAX_NAME - ending.length) + ending;
  }
  return plain || "attachment";
}
