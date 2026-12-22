import { AnnotationEditorType } from "pdfjs-dist";
import type { PDFViewer } from "./viewer";
import type { Point } from "./inkEraser";

export type Shape = "Rectangle" | "Oval" | "Arrow";
export type Fill = "none" | "ink" | "white";
type DrawingAction = { tool: Shape; color: string; fill: Fill; add: (page: number, data: Record<string, unknown>) => void }
  | { tool: "Eraser"; erase: (page: number, points: Point[], radius: number) => void };

function strokes(shape: Shape, start: Point, end: Point, scale: number): Point[][] {
  const [x, y] = start, [a, b] = end;
  if (shape === "Rectangle") {
    // Individual straight segments keep pdf.js from smoothing the corners as freehand ink.
    return [[start, [a, y]], [[a, y], end], [end, [x, b]], [[x, b], start]];
  }
  if (shape === "Arrow") {
    const angle = Math.atan2(b - y, a - x);
    const length = Math.min(12 * scale, Math.hypot(a - x, b - y) / 3);
    const wing = (offset: number): Point => [a - length * Math.cos(angle + offset), b - length * Math.sin(angle + offset)];
    return [[start, end], [wing(0.5), end], [end, wing(-0.5)]];
  }
  const oval = Array.from({ length: 64 }, (_, i): Point => {
    const angle = i * Math.PI / 32;
    return [(a + x + (a - x) * Math.cos(angle)) / 2, (b + y + (b - y) * Math.sin(angle)) / 2];
  });
  return [[...oval, oval[0]]];
}

function shapePaths(shape: Shape, paths: Point[][], fill: Fill) {
  const points = paths.map(line => Float32Array.from(line.flat()));
  if (shape !== "Rectangle" || fill === "none") return { points };
  // A filled rectangle needs one closed contour. Supply straight cubic segments so the ink fitter
  // doesn't round the corners of the five-point path.
  const corners = [paths[0][0], ...paths.map(line => line[1])];
  const line = [NaN, NaN, NaN, NaN, ...corners[0]];
  for (let i = 1; i < corners.length; i++) line.push(...corners[i - 1], ...corners[i], ...corners[i]);
  return { points: [Float32Array.from(corners.flat())], lines: [Float32Array.from(line)] };
}

export function drawShapes(container: HTMLElement, viewer: PDFViewer, action: DrawingAction) {
  const shape = action.tool;
  const fill = shape === "Eraser" || shape === "Arrow" ? "none" : action.fill;
  const color = shape === "Eraser" ? "currentColor" : fill === "white" ? "#FFFFFF" : action.color;
  if (shape === "Eraser") container.classList.add("erasing-ink");
  const listeners = new AbortController();
  let cancel: (() => void) | undefined;

  container.addEventListener("pointerdown", down => {
    if (cancel || !down.isPrimary || down.button !== 0 || !(down.target instanceof Element)) return;
    const layer = down.target.closest<HTMLElement>(".annotationEditorLayer.inkEditing");
    if (!layer || (shape !== "Eraser" && down.target !== layer)) return;
    const page = layer.closest<HTMLElement>(".page")!;
    const pageIndex = Number(page.dataset.pageNumber) - 1;
    const view = viewer.getPageView(pageIndex);
    const surface = page.querySelector(".canvasWrapper");
    if (!view?.viewport || !surface) return;
    down.preventDefault();
    down.stopPropagation();
    const viewport = view.viewport;
    const localPoint = (event: PointerEvent): Point => {
      const box = surface.getBoundingClientRect();
      return [Math.max(0, Math.min(1, (event.clientX - box.left) / box.width)) * viewport.width,
        Math.max(0, Math.min(1, (event.clientY - box.top) / box.height)) * viewport.height];
    };
    const start = localPoint(down);
    const trail = [start];
    const radius = 6 * viewport.width / surface.getBoundingClientRect().width;
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const path = document.createElementNS(svg.namespaceURI!, "path");
    svg.classList.add("shape-preview");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("viewBox", `0 0 ${viewport.width} ${viewport.height}`);
    path.setAttribute("fill", fill === "none" ? "none" : color);
    path.setAttribute("stroke", color);
    path.setAttribute("stroke-width", String(viewport.scale));
    if (shape === "Eraser") {
      path.setAttribute("stroke-width", String(radius * 2));
      path.setAttribute("stroke-linecap", "round");
      path.setAttribute("stroke-linejoin", "round");
      path.setAttribute("opacity", "0.25");
      path.setAttribute("d", "M" + start.join(" ") + " l0 0");
    }
    svg.append(path);
    page.append(svg);
    const gesture = new AbortController();
    const options = { signal: gesture.signal, capture: true };
    const finish = () => {
      gesture.abort();
      cancel = undefined;
      svg.remove();
      if (layer.hasPointerCapture(down.pointerId)) layer.releasePointerCapture(down.pointerId);
    };
    cancel = finish;
    layer.setPointerCapture(down.pointerId);
    layer.addEventListener("pointermove", event => {
      if (event.pointerId !== down.pointerId) return;
      if (shape === "Eraser") {
        const point = localPoint(event);
        trail.push(point);
        path.setAttribute("d", path.getAttribute("d") + " L" + point.join(" "));
        return;
      }
      const paths = strokes(shape, start, localPoint(event), viewport.scale);
      if (shape === "Rectangle" && fill !== "none") paths.splice(0, paths.length, paths.map(line => line[0]).concat([start]));
      path.setAttribute("d", paths.map(points => "M" + points.map(p => p.join(" ")).join(" L")).join(" "));
    }, options);
    layer.addEventListener("pointerup", event => {
      if (event.pointerId !== down.pointerId) return;
      event.stopPropagation();
      const end = localPoint(event);
      finish();
      const toPdf = ([x, y]: Point) => viewport.convertToPdfPoint(x, y) as Point;
      if (action.tool === "Eraser") {
        trail.push(end);
        action.erase(pageIndex, trail.map(toPdf), radius / viewport.scale);
        return;
      }
      const dx = Math.abs(start[0] - end[0]), dy = Math.abs(start[1] - end[1]);
      if ((shape === "Arrow" ? Math.hypot(dx, dy) : Math.min(dx, dy)) < 2) return;
      const paths = strokes(action.tool, start, end, viewport.scale).map(line => line.map(toPdf));
      const xs = paths.flat().map(p => p[0]), ys = paths.flat().map(p => p[1]);
      action.add(pageIndex, { annotationType: AnnotationEditorType.INK, pageIndex, rotation: 0, thickness: 1, opacity: 1,
        color: [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16)),
        rect: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)],
        paths: shapePaths(action.tool, paths, fill) });
    }, options);
    const cancelled = (event: PointerEvent) => { if (event.pointerId === down.pointerId) finish(); };
    layer.addEventListener("pointercancel", cancelled, options);
    layer.addEventListener("lostpointercapture", cancelled, options);
    window.addEventListener("blur", finish, options);
  }, { signal: listeners.signal, capture: true });
  return () => { cancel?.(); listeners.abort(); container.classList.remove("erasing-ink"); };
}
