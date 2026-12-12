import type { PDFDocumentProxy } from "../../pdf";
import type { OcrSession } from "../ocr/session/OcrSession";

export const MAX_PAGE_CHARS = 80_000;
export type PageText = { text: string; ocrOffset?: number; incomplete: boolean };

type TextItem = { str: string; hasEOL?: boolean; transform?: number[]; dir?: string; width?: number };
const isText = (item: unknown): item is TextItem =>
  !!item && typeof (item as TextItem).str === "string";

// Keep PDF.js's logical order, including RTL. Geometry only supplies missing breaks in
// horizontal text. Reordering two columns from positions alone can scramble tables.
function pageBuilder(limit: number) {
  let text = "";
  let incomplete = false;
  let previous: TextItem | undefined;
  return {
    add(items: unknown[]) {
      for (const item of items) {
        if (!isText(item) || (!item.str && !item.hasEOL)) continue;
        const a = previous?.transform, b = item.transform;
        const horizontal = a && b && Math.abs(a[1]) < 0.01 && Math.abs(b[1]) < 0.01;
        const height = horizontal ? Math.max(Math.abs(a[3]), Math.abs(b[3]), 1) : 1;
        const gap = horizontal ? Math.abs(a[5] - b[5]) : 0;
        const distance = horizontal && previous?.dir === "ltr" && item.dir === "ltr" && typeof previous.width === "number"
          ? b[4] - a[4] - previous.width : undefined;
        let breakBefore = "";
        if (text && !text.endsWith("\n")) {
          if (gap > height * 1.8 || (distance ?? 0) > height * 4) breakBefore = "\n\n";
          else if (gap > height * 0.6) breakBefore = "\n";
          else if (!/\s/u.test(text.at(-1)!) && !/^\s/u.test(item.str) && !(distance !== undefined && Math.abs(distance) < height * 0.1)) breakBefore = " ";
        }
        const suffix = item.hasEOL ? "\n" : "";
        const remaining = limit - text.length;
        if (breakBefore.length + item.str.length + suffix.length > remaining) {
          text += breakBefore.slice(0, remaining) + item.str.slice(0, Math.max(0, remaining - breakBefore.length));
          incomplete = true;
          return false;
        }
        text += breakBefore + item.str + suffix;
        previous = item;
      }
      return true;
    },
    finish() {
      if (incomplete && /[\uD800-\uDBFF]/.test(text.at(-1) ?? "")) text = text.slice(0, -1);
      return { text: text.replace(/[\t ]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim(), incomplete };
    },
  };
}

const lineKey = (line: string) => line.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

export async function extractPage(pdf: PDFDocumentProxy, pageNumber: number, signal: AbortSignal, session?: OcrSession): Promise<PageText> {
  signal.throwIfAborted();
  const pending = pdf.getPage(pageNumber);
  const page = await new Promise<Awaited<typeof pending>>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void pending.then(resolve, reject).then(() => signal.removeEventListener("abort", abort));
  });
  signal.throwIfAborted();
  const native = pageBuilder(MAX_PAGE_CHARS);
  const reader = (session ? session.nativeTextStream(page) : page.streamTextContent()).getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done || !native.add(value.items)) break;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
  const result = native.finish();
  if (session?.embedded.has(pageNumber)) return { ...result, ocrOffset: 0 };

  const recognized = session?.pages.get(pageNumber);
  if (!recognized?.length) return result;
  const ocr = pageBuilder(Math.max(0, MAX_PAGE_CHARS - result.text.length - 2));
  ocr.add(recognized);
  const extra = ocr.finish();
  const nativeLines = new Set(result.text.split("\n").map(lineKey));
  const text = extra.text.split("\n").filter(line => !line.trim() || !nativeLines.has(lineKey(line))).join("\n").trim();
  const separator = result.text ? "\n\n" : "";
  return {
    text: text ? result.text + separator + text : result.text,
    ocrOffset: text ? result.text.length + separator.length : undefined,
    incomplete: result.incomplete || extra.incomplete,
  };
}
