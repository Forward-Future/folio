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
  let editor: Element | null = null;
  const textInput = '.freeTextEditor .internal[contenteditable="true"]';
  let resume: { target: Element; restore: () => void } | null = null;
  const onManager = ({ uiManager }: { uiManager: AnnotationEditorUIManager }) => {
    ui = uiManager;
    editor = null;
    resume = null;
  };
  const onFocusIn = (event: FocusEvent) => {
    const target = event.target;
    const pending = resume;
    // After removing an empty box, pdf.js focuses the page's layer first and the viewer a moment later.
    if (pending?.target === container && target instanceof Element && target.matches(".annotationEditorLayer")) return;
    if (pending && target === pending.target) {
      // pdf.js may still have to move the box in the page, which would reset the cursor. Let it finish first.
      setTimeout(() => {
        if (resume !== pending) return;
        resume = null;
        pending.restore();
      });
      return;
    }
    resume = null;
    if (target instanceof Element && container.contains(target) && target.matches(textInput)) {
      editor = target.closest(".freeTextEditor");
    }
  };
  const onFocusOut = (event: FocusEvent) => {
    // A layout switch takes window focus but leaves the text input active.
    const active = document.activeElement;
    if (event.target !== active || !active?.matches(textInput) || !editor) return;
    const manager = ui, element = editor;
    const box = manager?.getEditor(element.id);
    if (!box) return;
    // Let pdf.js commit text (or remove an empty box) in case the window closes
    // in the background. It returns focus to the viewer when it removes a box.
    const empty = box.isEmpty();
    const selection = document.getSelection();
    if (!selection?.anchorNode || !selection.focusNode) return;
    // Save the endpoints, since pdf.js can move the box and collapse a live Range.
    const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
    const restore = () => {
      if (ui !== manager || (!empty && !element.isConnected)) return;
      const { scrollLeft, scrollTop } = container;
      if (empty) manager?.rebuild(box);
      box.enterInEditMode();
      if (active.contains(anchorNode) && active.contains(focusNode)) {
        selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
      }
      // Stay where the user scrolled while the window was in the background.
      container.scrollTo(scrollLeft, scrollTop);
    };
    resume = { target: empty ? container : element, restore };
  };
  const onModeChanged = ({ mode }: { mode: number }) => {
    if (mode !== AnnotationEditorType.FREETEXT) {
      editor = null;
      resume = null;
    }
  };
  const onPointerDown = (event: PointerEvent) => {
    // Losing focus already removed an empty box, but clicking away still has to end its edit.
    const removed = resume?.target === container;
    resume = null;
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
    if (!(editor?.isConnected || removed) || editor?.contains(target) || target.closest('[aria-label="Annotation options"]')) return;

    // Changing mode commits nonempty text and removes empty editors through pdf.js.
    // Capture runs before its layer pointer handlers and the browser's focus change.
    // Do not leave a pointer-down pending in a layer whose pointer-up listener is being removed.
    if (container.contains(target)) event.stopPropagation();
    // Otherwise pdf.js moves focus from the clicked field to the viewer when it removes an empty box.
    else if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    viewer.annotationEditorMode = { mode: AnnotationEditorType.NONE };
    editor = null;
  };
  // On the document, so focus moving to the toolbar or a search field drops a pending restore.
  document.addEventListener("focusin", onFocusIn);
  container.addEventListener("focusout", onFocusOut, true);
  eventBus.on("annotationeditoruimanager", onManager);
  eventBus.on("annotationeditormodechanged", onModeChanged);
  document.addEventListener("pointerdown", onPointerDown, true);
  return () => {
    document.removeEventListener("focusin", onFocusIn);
    container.removeEventListener("focusout", onFocusOut, true);
    eventBus.off("annotationeditoruimanager", onManager);
    eventBus.off("annotationeditormodechanged", onModeChanged);
    document.removeEventListener("pointerdown", onPointerDown, true);
  };
}
