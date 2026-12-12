import { AnnotationEditorType, type AnnotationEditorUIManager } from "pdfjs-dist";
import type { EventBus, PDFViewer } from "./viewer";

/** In Select, let the first drag move a box without arming Text or applying the current ink color. */
function moveTextBox(event: PointerEvent, box: HTMLElement, ui: AnnotationEditorUIManager) {
  const editor = ui.getEditor(box.id);
  if (!editor || editor.annotationElementId) return;
  event.preventDefault();
  event.stopPropagation();
  box.setPointerCapture(event.pointerId);
  const drag = new AbortController();
  let x = event.clientX, y = event.clientY;
  // Use the same rotation, page bounds, and single undo step as dragging in the Text tool.
  ui.setSelected(editor);
  ui.setUpDragSession();
  box.addEventListener("pointermove", move => {
    if (move.pointerId !== event.pointerId) return;
    const [dx, dy] = editor.screenToPageTranslation(move.clientX - x, move.clientY - y);
    ui.dragSelectedEditors(dx, dy);
    x = move.clientX; y = move.clientY;
  }, { signal: drag.signal });
  const finish = () => {
    drag.abort();
    ui.endDragSession();
    ui.unselectAll();
  };
  box.addEventListener("lostpointercapture", finish, { signal: drag.signal });
  window.addEventListener("blur", finish, { signal: drag.signal });
}

export function enableTextEditing(container: HTMLElement, viewer: PDFViewer, eventBus: EventBus) {
  let ui: AnnotationEditorUIManager | null = null;
  const onManager = ({ uiManager }: { uiManager: AnnotationEditorUIManager }) => { ui = uiManager; };
  let editor: Element | null = null;
  const onFocusIn = (event: FocusEvent) => {
    const target = event.target;
    if (target instanceof Element && container.contains(target)
      && target.matches('.freeTextEditor .internal[contenteditable="true"]')) {
      editor = target.closest(".freeTextEditor");
    }
  };
  const onModeChanged = ({ mode }: { mode: number }) => {
    if (mode !== AnnotationEditorType.FREETEXT) editor = null;
  };
  const onPointerDown = (event: PointerEvent) => {
    if (!event.isPrimary || event.button !== 0 || event.ctrlKey) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const mode = Number(viewer.annotationEditorMode);
    if (mode === AnnotationEditorType.NONE && ui && container.contains(target) && !target.closest(".editToolbar")) {
      const box = target.closest<HTMLElement>(".freeTextEditor.draggable");
      if (box) moveTextBox(event, box, ui);
      return;
    }
    if (mode !== AnnotationEditorType.FREETEXT) return;
    if (!editor?.isConnected || editor.contains(target) || target.closest('[aria-label="Annotation options"]')) return;

    // Changing mode commits nonempty text and removes empty editors through pdf.js.
    // Capture runs before its layer pointer handlers and the browser's focus change.
    // Do not leave a pointer-down pending in a layer whose pointer-up listener is being removed.
    if (container.contains(target)) event.stopPropagation();
    viewer.annotationEditorMode = { mode: AnnotationEditorType.NONE };
    editor = null;
  };
  container.addEventListener("focusin", onFocusIn);
  eventBus.on("annotationeditoruimanager", onManager);
  eventBus.on("annotationeditormodechanged", onModeChanged);
  document.addEventListener("pointerdown", onPointerDown, true);
  return () => {
    container.removeEventListener("focusin", onFocusIn);
    eventBus.off("annotationeditoruimanager", onManager);
    eventBus.off("annotationeditormodechanged", onModeChanged);
    document.removeEventListener("pointerdown", onPointerDown, true);
  };
}
