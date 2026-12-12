import type { PDFViewer } from "./viewer";

// In page mode PDF.js mounts just this page or spread. The surrounding space for the
// floating controls can overflow even in Fit page, so measure the sheets themselves.
function pageRange(container: HTMLElement) {
  let top = Infinity, bottom = 0;
  for (const page of container.querySelectorAll<HTMLElement>(".pdfViewer .page")) {
    const start = page.offsetTop + page.clientTop;
    top = Math.min(top, start);
    bottom = Math.max(bottom, start + page.clientHeight);
  }
  if (bottom - top <= container.clientHeight + 1) return null;
  return { top, bottom: container.scrollHeight - container.clientHeight };
}

export function scrollOrTurn(container: HTMLElement, viewer: PDFViewer, delta: number, canTurn = true) {
  const range = pageRange(container);
  const current = container.scrollTop;
  if (range && (delta > 0 ? current < range.bottom - 1 : current > range.top + 1)) {
    // Keep some overlap even for a wheel set to scroll an entire screen at once.
    const step = Math.sign(delta) * Math.min(Math.abs(delta), container.clientHeight * 0.85);
    container.scrollTop = Math.max(range.top, Math.min(range.bottom, current + step));
    return "scroll";
  }
  if (!canTurn) return;
  if (delta > 0) viewer.nextPage();
  else if (viewer.previousPage()) {
    const previous = pageRange(container);
    if (previous) container.scrollTop = previous.bottom;
  }
  return "turn";
}

/** A trackpad swipe can scroll to an edge or turn a page, but its momentum must
 * never carry the reader past that edge or scroll into a newly opened page. */
export function enableWheelPaging(container: HTMLElement, viewer: PDFViewer) {
  let lastTime = -Infinity;
  let travel = 0;
  let action: "scroll" | "turn" | undefined;
  let lastWasNotch = false;
  const onWheel = (event: WheelEvent) => {
    if (!viewer.pdfDocument || !viewer.pagesCount || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey
      || !event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY)
      || (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable=true]"))) return;
    event.preventDefault();
    // Chromium reports wheel detents in multiples of 120 even when its standard delta is in pixels.
    const ticks = (event as WheelEvent & { wheelDeltaY?: number }).wheelDeltaY;
    if (event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL) {
      lastTime = -Infinity;
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : container.clientHeight;
      scrollOrTurn(container, viewer, event.deltaY * unit);
      return;
    }
    // Consecutive notches are distinct clicks. Smaller deltas after a notch-sized
    // first event are still part of the same trackpad gesture.
    const detent = (!!ticks && ticks % 120 === 0) || Math.abs(event.deltaY) % 100 === 0;
    const sameSwipe = event.timeStamp - lastTime <= 160 && Math.sign(event.deltaY) === Math.sign(travel)
      && !(detent && lastWasNotch);
    if (!sameSwipe) {
      travel = 0;
      action = undefined;
    }
    lastWasNotch = detent && !sameSwipe;
    lastTime = event.timeStamp;
    travel += event.deltaY;
    if (action === "turn") return;
    const canTurn = action !== "scroll" && (detent || Math.abs(travel) >= 24);
    action = scrollOrTurn(container, viewer, event.deltaY, canTurn) ?? action;
  };
  container.addEventListener("wheel", onWheel, { passive: false });
  return () => container.removeEventListener("wheel", onWheel);
}
