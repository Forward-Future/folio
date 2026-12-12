import "./handPan.css";

/** Temporarily grab the page without changing the selected annotation tool. */
export function enableHandPan(container: HTMLElement) {
  const listeners = new AbortController();
  const capture = { capture: true, signal: listeners.signal };
  let drag: { id: number; x: number; y: number; left: number; top: number } | null = null;
  let suppressClick = false;

  function stop() {
    delete container.dataset.handPan;
    if (drag && container.hasPointerCapture(drag.id)) container.releasePointerCapture(drag.id);
    drag = null;
  }

  window.addEventListener("keydown", event => {
    if (event.key === "Escape") { stop(); return; }
    if (event.key !== " " || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
      event.isComposing || event.defaultPrevented || (event.repeat && !container.dataset.handPan)) return;
    const target = event.target;
    if (!(target instanceof Element) || (target !== document.body && !container.contains(target)) ||
      target.closest('a, button, input, textarea, select, [contenteditable=true], [role=button], .editToolbar') ||
      document.querySelector('[aria-modal="true"], [role="menu"]')) return;
    event.preventDefault();
    if (!drag) container.dataset.handPan = "ready";
  }, capture);
  window.addEventListener("keyup", event => { if (event.key === " ") stop(); }, capture);
  window.addEventListener("blur", stop, { signal: listeners.signal });

  // Capture before PDF.js and the document's signature and drawing handlers.
  window.addEventListener("pointerdown", event => {
    if (!event.isPrimary || event.button !== 0) return;
    suppressClick = false;
    if (!container.dataset.handPan || event.pointerType === "touch" || !(event.target instanceof Node) ||
      !container.contains(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    container.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, left: container.scrollLeft, top: container.scrollTop };
    container.dataset.handPan = "dragging";
    suppressClick = true;
  }, capture);
  window.addEventListener("pointermove", event => {
    if (drag?.id !== event.pointerId) return;
    event.stopPropagation();
    container.scrollLeft = drag.left + drag.x - event.clientX;
    container.scrollTop = drag.top + drag.y - event.clientY;
  }, capture);

  const finish = (event: PointerEvent) => {
    if (drag?.id !== event.pointerId) return;
    event.stopPropagation();
    drag = null;
    container.dataset.handPan = "ready";
  };
  window.addEventListener("pointerup", finish, capture);
  window.addEventListener("pointercancel", finish, capture);
  container.addEventListener("lostpointercapture", finish, capture);
  // Cancelling pointerdown alone still lets Chromium send a click to a link or annotation.
  window.addEventListener("click", event => {
    if (!suppressClick || !event.detail || !(event.target instanceof Node) || !container.contains(event.target)) return;
    suppressClick = false;
    event.preventDefault();
    event.stopPropagation();
  }, capture);

  return () => { stop(); listeners.abort(); };
}
