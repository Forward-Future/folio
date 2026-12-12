import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type CSSProperties, type Ref, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { PageViewport } from "pdfjs-dist";
import type { PDFDocumentProxy } from "./pdf";
import type { EventBus, PDFViewer } from "./viewer";
import type { Change, EditorReply, EditorRequest, EditTarget } from "./contentEditor.worker";
import type { PdfChange } from "./versionHistory";
import { ImagePlacement, type ImageDraft } from "./ImagePlacement";
import { hasHangul, koreanLabels, needsKoreanLabel } from "./koreanEditing";
import { isCentered, lineMiddle } from "./linePlacement";
import { isArabicText, isUnreadableText, unsupportedDirection, RIGHT_TO_LEFT_MESSAGE, UNREADABLE_MESSAGE } from "./textDirection";

export interface ContentEditorHandle { finish: () => Promise<boolean>; deselect: () => boolean }
interface Surface { page: number; host: HTMLDivElement; viewport: PageViewport }
interface Selected { page: number; target: EditTarget; paper: string }
export interface NextSelection { from: PDFDocumentProxy; page: number; target: EditTarget }

function rectangle(t: EditTarget, v: PageViewport) {
  const [x1, y1] = v.convertToViewportPoint(t.box[0], t.box[1]);
  const [x2, y2] = v.convertToViewportPoint(t.box[2], t.box[3]);
  return { left: Math.min(x1,x2), top: Math.min(y1,y2), width: Math.abs(x2-x1), height: Math.abs(y2-y1) };
}

function paperColor(surface: Surface, target: EditTarget) {
  const canvas = surface.host.parentElement?.querySelector<HTMLCanvasElement>(".canvasWrapper canvas");
  const context = canvas?.getContext("2d");
  if (!canvas || !context) return "white";
  const { left, top } = rectangle(target, surface.viewport);
  const x = Math.max(0, Math.min(canvas.width - 1, Math.floor(left / surface.viewport.width * canvas.width) - 1));
  const y = Math.max(0, Math.min(canvas.height - 1, Math.floor(top / surface.viewport.height * canvas.height) - 1));
  const [r,g,b] = context.getImageData(x,y,1,1).data;
  return 'rgb(' + [r,g,b].join(" ") + ')';
}

const UNREADABLE_LABEL = "Unreadable text";

function inputStyle(t: EditTarget, v: PageViewport, paper: string, keepLineVisible: boolean) {
  const s = t.style!, [x,y] = s.origin;
  const [ox,oy] = v.convertToViewportPoint(x,y);
  const [ex,ey] = v.convertToViewportPoint(x+s.axis[0], y+s.axis[1]);
  const [ux,uy] = v.convertToViewportPoint(x,y+s.size);
  const size = Math.max(1, Math.hypot(ux-ox,uy-oy));
  const angle = Math.atan2(ey-oy,ex-ox), box = rectangle(t,v);
  const width = Math.abs(Math.cos(angle))*box.width + Math.abs(Math.sin(angle))*box.height;
  const centered = isCentered(t);
  const [px,py] = centered ? lineMiddle(t) : s.anchor ?? s.origin;
  const anchor = v.convertToViewportPoint(px, py);
  const across = centered ? "-50%" : s.anchor ? "-100%" : "0";
  // The page clips its editing layer. Flip the field above the baseline near the edge, even on a rotated page.
  const belowX = anchor[0] - Math.sin(angle) * size * 1.75;
  const belowY = anchor[1] + Math.cos(angle) * size * 1.75;
  const fitsBelow = belowX >= 0 && belowX <= v.width && belowY >= 0 && belowY <= v.height;
  const drop = keepLineVisible ? (fitsBelow ? 0.5 : -2.25) : -0.88;
  return { left: anchor[0], top: anchor[1], minWidth: Math.max(width+4, size), fontSize: size,
    fontFamily: s.flags & 1 ? "monospace" : s.flags & 2 ? "serif" : "sans-serif",
    fontWeight: s.bold ? 700 : 400, fontStyle: s.flags & 64 ? "italic" : "normal", color: s.color, background: paper, textAlign: centered ? "center" : undefined,
    transform: `rotate(${angle}rad) translate(${across}, ${drop}em)` } satisfies CSSProperties;
}

export function ContentEditor({ ref, nextSelection, pdf, viewer, bus, snapshot, apply, onDirty, imageDraft, setImageDraft }: {
  ref: Ref<ContentEditorHandle>; pdf: PDFDocumentProxy; viewer: PDFViewer; bus: EventBus;
  nextSelection: RefObject<NextSelection | null>;
  imageDraft: ImageDraft | null; setImageDraft: (draft: ImageDraft | null) => void;
  snapshot: () => Promise<Uint8Array>; apply: (bytes: Uint8Array, change: PdfChange) => Promise<boolean>; onDirty: (dirty: boolean) => void;
}) {
  const [surfaces, setSurfaces] = useState<Surface[]>([]);
  const [targets, setTargets] = useState<Map<number, EditTarget[]>>(() => new Map());
  const [selected, setSelected] = useState<Selected | null>(null);
  const [face, setFace] = useState<{ target: EditTarget; family: string } | null>(null);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const worker = useRef<Worker | null>(null);
  const waiter = useRef<{ resolve: (data: Uint8Array) => void; reject: (reason: Error) => void } | null>(null);
  const pending = useRef<Promise<boolean> | null>(null);
  const draftRef = useRef(imageDraft);
  draftRef.current = imageDraft;
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const unreadable = selected?.target.kind === "text" && isUnreadableText(selected.target.label);
  const modified = selected?.target.kind === "text" && (unreadable ? value.trim() !== "" : value !== selected.target.label);
  const dirty = !!modified || !!imageDraft || busy;
  useEffect(() => { onDirty(dirty); return () => onDirty(false); }, [dirty, onDirty]);

  useEffect(() => {
    const w = new Worker(new URL("./contentEditor.worker.ts", import.meta.url), { type: "module" });
    worker.current = w;
    const hosts = new Map<number, HTMLDivElement>(), requested = new Set<number>();
    let initialized = false, frame = 0;
    const refresh = () => {
      if (viewer.pdfDocument !== pdf || !viewer.pagesCount) return;
      const visible = viewer._getVisiblePages() as { views?: { id: number }[] };
      const pages = new Set(visible.views?.map(v => v.id));
      if (selectedRef.current) pages.add(selectedRef.current.page);
      if (draftRef.current) pages.add(draftRef.current.page);
      const next: Surface[] = [];
      for (const page of pages) {
        const view = viewer.getPageView(page-1);
        if (!view?.div.isConnected || !view.pdfPage || !view.div.querySelector(".canvasWrapper")) continue;
        let host = hosts.get(page);
        if (!host) { host = document.createElement("div"); host.className = "folio-content-layer"; host.tabIndex = -1; hosts.set(page,host); }
        if (host.parentElement !== view.div) {
          view.div.append(host);
          if (selectedRef.current?.page === page && input.current && host.contains(input.current)) {
            input.current.focus({ preventScroll: true });
          }
        }
        next.push({ page, host, viewport: view.viewport });
        if (initialized && !requested.has(page)) { requested.add(page); w.postMessage({ page } satisfies EditorRequest); }
      }
      for (const [page,host] of hosts) if (!pages.has(page)) { host.remove(); hosts.delete(page); }
      setSurfaces(old => old.length === next.length && next.every((s,i) => s.host === old[i].host && s.viewport === old[i].viewport) ? old : next);
    };
    const schedule = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(refresh); };
    const events = ["pagesinit", "updateviewarea", "pagerendered", "scalechanging", "rotationchanging"];
    for (const event of events) bus.on(event, schedule);
    const fail = (reason: Error) => { setError(reason.message); waiter.current?.reject(reason); waiter.current = null; };
    w.onmessage = ({ data }: MessageEvent<EditorReply>) => {
      if ("error" in data) {
        if (data.page === undefined) fail(new Error(data.error));
        else setError(data.error);
      } else if ("bytes" in data) { waiter.current?.resolve(data.bytes); waiter.current = null; }
      else {
        const show = (items: EditTarget[]) => {
          if (worker.current === w) setTargets(old => new Map(old).set(data.page, items));
        };
        if (data.targets.some(needsKoreanLabel)) {
          void pdf.getPage(data.page).then(page => page.getTextContent())
            .then(content => show(koreanLabels(data.targets, content.items)))
            .catch(() => show(data.targets));
        } else show(data.targets);
      }
    };
    w.onerror = () => fail(new Error("The PDF editor stopped. Exit and re-enter Edit mode to try again."));
    void pdf.getData().then(source => {
      if (worker.current !== w) return;
      w.postMessage({ source } satisfies EditorRequest); initialized = true; schedule();
    }).catch(() => { if (worker.current === w) fail(new Error("Couldn't read this PDF for editing.")); });
    schedule();
    return () => {
      for (const event of events) bus.off(event, schedule);
      cancelAnimationFrame(frame);
      w.terminate(); worker.current = null;
      waiter.current?.reject(new Error("The document changed.")); waiter.current = null;
      for (const host of hosts.values()) host.remove();
    };
  }, [pdf, viewer, bus]);

  useLayoutEffect(() => {
    if (selected?.target.kind === "text") { input.current?.focus({ preventScroll: true }); input.current?.select(); }
  }, [selected]);

  const commit = (change: Change, page = selected?.page): Promise<boolean> => {
    if (pending.current) return pending.current;
    const w = worker.current;
    if (!w || !page) return Promise.resolve(false);
    setBusy(true); setError("");
    const transaction = (async () => {
      try {
        const data = await snapshot();
        if (worker.current !== w) return false;
        const result = await new Promise<Uint8Array>((resolve,reject) => {
          waiter.current = { resolve, reject };
          w.postMessage({ page, change, snapshot: data } satisfies EditorRequest);
        });
        const detail: PdfChange = change.kind === "text"
          ? { kind: "text", page, before: unreadable ? UNREADABLE_LABEL : selected!.target.label, after: change.text }
          : { kind: "image", page, fileName: change.file.name, inserted: change.kind === "insertImage" };
        return worker.current === w && await apply(result, detail);
      } catch (e) {
        if (worker.current === w) { setError(e instanceof Error ? e.message : "Couldn't apply the edit."); input.current?.focus({ preventScroll: true }); }
        return false;
      } finally { pending.current = null; if (worker.current === w) setBusy(false); }
    })();
    pending.current = transaction; return transaction;
  };
  const finish = () => {
    if (pending.current) return pending.current;
    if (imageDraft) return commit({ kind: "insertImage", file: imageDraft.file, box: imageDraft.box, rotation: imageDraft.rotation }, imageDraft.page);
    if (selected && modified) return commit({ kind: "text", index: selected.target.index, text: value });
    setSelected(null); return Promise.resolve(true);
  };
  useImperativeHandle(ref, () => ({ finish, deselect: () => {
    if (pending.current) return false;
    if (imageDraft) { setImageDraft(null); setError(""); return true; }
    if (!selected) return false;
    selectedRef.current = null; setSelected(null); setError(""); return true;
  } }));

  const pick = (s: Surface, target: EditTarget) => {
    if (pending.current || imageDraft) return;
    if (target.kind === "text" && unsupportedDirection(target.label)) {
      selectedRef.current = null; setSelected(null); setError(RIGHT_TO_LEFT_MESSAGE);
      return;
    }
    const startsEmpty = isUnreadableText(target.label);
    setError(""); setValue(startsEmpty ? "" : target.label); setSelected({ page: s.page, target, paper: target.style ? paperColor(s,target) : "" });
    // A subset's glyph codes can differ from Unicode even for punctuation in a Hangul line.
    if (!target.style || target.fitted || startsEmpty || isArabicText(target.label) || hasHangul(target.label)) return;
    // Use the same embedded or system font as the page renderer while the caret is visible.
    const origin = target.style.origin;
    void pdf.getPage(s.page).then(async page => {
      const content = await page.getTextContent();
      let distance = Infinity, name = "";
      for (const item of content.items) {
        if (!("str" in item) || !item.str.trim()) continue;
        const delta = Math.hypot(item.transform[4] - origin[0], item.transform[5] - origin[1]);
        if (delta < distance) { distance = delta; name = item.fontName; }
      }
      if (distance > target.style!.size || !page.commonObjs.has(name)) return;
      const font = page.commonObjs.get(name);
      const family = font.systemFontInfo?.css || `"${font.loadedName}", ${font.fallbackName || content.styles[name].fontFamily}`;
      if (selectedRef.current?.target === target) setFace({ target, family });
    }).catch(() => {});
  };
  useEffect(() => {
    const queued = nextSelection.current;
    if (!queued || queued.from === pdf) return;
    const surface = surfaces.find(s => s.page === queued.page), items = targets.get(queued.page);
    if (!surface || !items) return;
    nextSelection.current = null;
    const next = items.find(t => t.kind === queued.target.kind && t.label === queued.target.label
      && t.box.every((n,i) => Math.abs(n - queued.target.box[i]) < 0.1));
    if (next) pick(surface, next);
  }, [pdf, surfaces, targets, nextSelection]);

  useEffect(() => {
    if (!selected) return;
    const outside = (e: PointerEvent) => {
      if (!pending.current && e.target instanceof Element && !e.target.closest(".folio-inline-text, .folio-image-actions, .folio-content-target, [data-insert-image]")) void finish();
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [selected, value]);
  useEffect(() => {
    if (selected || error !== RIGHT_TO_LEFT_MESSAGE) return;
    const clear = () => setError("");
    document.addEventListener("pointerdown", clear);
    return () => document.removeEventListener("pointerdown", clear);
  }, [selected, error]);

  return <>
    {surfaces.map(s => createPortal(<>
      {(targets.get(s.page) ?? []).map(t => <button key={t.index} type="button" className="folio-content-target"
        data-kind={t.kind} data-locked={t.kind === "text" && unsupportedDirection(t.label) ? "" : undefined}
        aria-label={isUnreadableText(t.label) ? UNREADABLE_LABEL : t.label} aria-pressed={selected?.page === s.page && selected.target === t}
        disabled={busy || !!imageDraft} style={rectangle(t,s.viewport)} onClick={() => pick(s,t)}
        onPointerDown={e => {
          if (!modified || e.button !== 0) return;
          e.preventDefault();
          nextSelection.current = { from: pdf, page: s.page, target: t };
          void finish().then(ok => { if (!ok) nextSelection.current = null; });
        }} />)}
      {imageDraft?.page === s.page && <ImagePlacement draft={imageDraft} viewport={s.viewport} onChange={setImageDraft} disabled={busy} />}
      {selected?.page === s.page && (selected.target.kind === "text" ? <>
        {!unreadable && <div className="folio-old-text" style={{ ...rectangle(selected.target,s.viewport), background: selected.paper }} />}
        <input ref={input} className="folio-inline-text" dir="auto" aria-label="Edit text on page" maxLength={32767}
          lang={hasHangul(value) ? "ko" : undefined}
          placeholder={unreadable ? "New text" : undefined}
          style={{ ...inputStyle(selected.target,s.viewport,selected.paper, unreadable),
            ...(unreadable || selected.target.fitted || isArabicText(selected.target.label) || isArabicText(value)
              ? { fontFamily: "FolioArabic, sans-serif" } : face?.target === selected.target ? { fontFamily: face.family } : {}) }} value={value} readOnly={busy}
          onChange={e => { setValue(e.target.value); setError(""); }}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Tab" && !pending.current) void finish();
            if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); void finish(); }
            if (e.key === "Escape" && !pending.current) { e.stopPropagation(); selectedRef.current = null; setSelected(null); setError(""); }
          }} />
      </> : <div className="folio-image-actions" style={{ left: rectangle(selected.target,s.viewport).left, top: rectangle(selected.target,s.viewport).top }}>
        <button className="btn" disabled={busy} onClick={() => file.current?.click()}>Replace image…</button>
        <input hidden ref={file} type="file" aria-label="Replacement image" accept="image/png,image/jpeg" onChange={e => {
          const picked = e.target.files?.[0]; e.target.value = "";
          if (picked) void commit({ kind: "image", index: selected.target.index, file: picked });
        }} />
      </div>)}
    </>,s.host,s.page))}
    {imageDraft && <div className="folio-place-actions" role="toolbar" aria-label="Image placement">
      <button type="button" className="btn" disabled={busy} onClick={() => { setImageDraft(null); setError(""); }}>Cancel</button>
      <button type="button" className="btn primary" disabled={busy} onClick={() => void finish()}>Place image</button>
    </div>}
    <div className="folio-edit-status" role={error ? "alert" : "status"}>{error || (busy ? "Applying edit…" : unreadable ? UNREADABLE_MESSAGE :
      !imageDraft && surfaces.length > 0 && surfaces.every(s => targets.get(s.page)?.length === 0) ? "No editable text or images on this page." : "")}</div>
  </>;
}
