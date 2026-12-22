// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { enableHandPan } from "./handPan";
import { enableWheelPaging, scrollOrTurn } from "./wheelPaging";
import type { PDFViewer } from "./viewer";

afterEach(() => document.body.replaceChildren());

function reader(height: number, secondHeight?: number) {
  const container = document.createElement("div");
  const sheets = document.createElement("div");
  sheets.className = "pdfViewer";
  container.append(sheets);
  document.body.append(container);
  const heights = secondHeight ? [height, secondHeight] : [height];
  for (const clientHeight of heights) {
    const page = document.createElement("div");
    page.className = "page";
    Object.defineProperties(page, {
      clientHeight: { value: clientHeight }, offsetTop: { value: 29 }, clientTop: { value: 9 },
    });
    sheets.append(page);
  }
  Object.defineProperties(container, {
    clientHeight: { value: 600 }, scrollHeight: { value: Math.max(...heights) + 158 },
  });
  container.scrollTop = 38;
  const viewer = {
    pdfDocument: {}, pagesCount: 3, nextPage: vi.fn(() => true), previousPage: vi.fn(() => true),
  } as unknown as PDFViewer;
  return { container, viewer };
}

it("ignores surrounding padding for fit pages but reads the taller sheet in a spread", () => {
  const fit = reader(595);
  scrollOrTurn(fit.container, fit.viewer, 48);
  expect(fit.viewer.nextPage).toHaveBeenCalledOnce();
  const { container, viewer } = reader(595, 1050);
  scrollOrTurn(container, viewer, 48);
  expect(container.scrollTop).toBe(86);
  expect(viewer.nextPage).not.toHaveBeenCalled();
  scrollOrTurn(container, viewer, -100);
  expect(container.scrollTop).toBe(38);
  expect(viewer.previousPage).not.toHaveBeenCalled();
  scrollOrTurn(container, viewer, -48);
  expect(viewer.previousPage).toHaveBeenCalledOnce();
  expect(container.scrollTop).toBe(608);
});

it("does not jump to the bottom when already on the first page or skip text with large deltas", () => {
  const { container, viewer } = reader(1700);
  vi.mocked(viewer.previousPage).mockReturnValue(false);
  scrollOrTurn(container, viewer, -48);
  expect(container.scrollTop).toBe(38);
  scrollOrTurn(container, viewer, 3000);
  expect(container.scrollTop).toBeGreaterThan(38);
  expect(container.scrollTop).toBeLessThan(638);
  expect(viewer.nextPage).not.toHaveBeenCalled();
});

it("keeps each swipe on one page, and ignores zoom gestures, horizontal input and form fields", () => {
  const { container, viewer } = reader(800);
  const stop = enableWheelPaging(container, viewer);
  const wheel = (deltaY: number, time: number, options: WheelEventInit = {}, target: HTMLElement = container) => {
    const event = new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true, ...options });
    Object.defineProperty(event, "timeStamp", { value: time });
    return target.dispatchEvent(event);
  };
  container.scrollTop = 350;
  wheel(9, 0);
  wheel(100, 8);
  wheel(14, 18);
  expect(container.scrollTop).toBe(358);
  expect(viewer.nextPage).not.toHaveBeenCalled();
  wheel(12, 500);
  wheel(13, 515);
  wheel(60, 530);
  expect(viewer.nextPage).toHaveBeenCalledOnce();
  expect(wheel(50, 535, { ctrlKey: true })).toBe(true);
  expect(wheel(40, 540, { deltaX: 60 })).toBe(true);
  const input = document.createElement("input");
  container.append(input);
  expect(wheel(50, 550, {}, input)).toBe(true);
  container.scrollTop = 350;
  wheel(100, 800);
  wheel(35, 806);
  expect(viewer.nextPage).toHaveBeenCalledOnce();
  wheel(100, 1100);
  wheel(100, 1110);
  expect(viewer.nextPage).toHaveBeenCalledTimes(3);
  stop();
  expect(wheel(100, 1000)).toBe(true);
});

it("Space-drag takes precedence over links and annotations and releases on blur", () => {
  const { container } = reader(800);
  const stop = enableHandPan(container);
  const link = document.createElement("a");
  const field = document.createElement("input");
  container.append(link, field);
  const space = (target: HTMLElement) => target.dispatchEvent(new KeyboardEvent("keydown", { key: " ", cancelable: true, bubbles: true }));
  const pointer = (type: string, x: number, y: number) => link.dispatchEvent(new PointerEvent(type, {
    pointerId: 1, isPrimary: true, button: 0, pointerType: "mouse", clientX: x, clientY: y, cancelable: true, bubbles: true,
  }));
  container.setPointerCapture = vi.fn();
  container.hasPointerCapture = () => true;
  container.releasePointerCapture = vi.fn();
  const onDown = vi.fn();
  link.addEventListener("pointerdown", onDown);
  try {
    expect(space(field)).toBe(true);
    expect(space(link)).toBe(true);
    expect(space(document.body)).toBe(false);
    expect(pointer("pointerdown", 80, 100)).toBe(false);
    expect(onDown).not.toHaveBeenCalled();
    pointer("pointermove", 30, 45);
    expect([container.scrollLeft, container.scrollTop]).toEqual([50, 93]);
    window.dispatchEvent(new Event("blur"));
    expect(container.releasePointerCapture).toHaveBeenCalledWith(1);
    pointer("pointermove", 10, 22);
    expect([container.scrollLeft, container.scrollTop]).toEqual([50, 93]);
    expect(link.dispatchEvent(new MouseEvent("click", { detail: 1, bubbles: true, cancelable: true }))).toBe(false);
    expect(pointer("pointerdown", 80, 100)).toBe(true);
    expect(onDown).toHaveBeenCalledOnce();
  } finally {
    stop();
  }
});
