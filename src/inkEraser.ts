export type Point = [number, number];
export interface InkPaths { points: Float32Array[]; lines: Float32Array[] }

/** Keep pdf.js's original samples and fitted curves paired. A pen group can contain many strokes. */
export function keepStrokes(paths: InkPaths, touched: (line: Float32Array) => boolean): InkPaths {
  const kept: InkPaths = { points: [], lines: [] };
  paths.lines.forEach((line, i) => {
    if (!touched(line)) {
      kept.lines.push(line);
      kept.points.push(paths.points[i]);
    }
  });
  return kept;
}

/** Sample the whole sweep, even if two successive pointer events are far apart. */
export function sweep(points: Point[], radius: number) {
  const samples = [points[0]];
  for (let i = 1; i < points.length; i++) {
    const [x, y] = points[i - 1];
    const dx = points[i][0] - x, dy = points[i][1] - y;
    const steps = Math.ceil(Math.hypot(dx, dy) / radius);
    for (let j = 1; j <= steps; j++) samples.push([x + dx * j / steps, y + dy * j / steps]);
  }
  return samples;
}

/** Hit-test the same Bézier curves the page shows, in PDF units. Dots and straight lines have no controls. */
export function inkHitTest(points: Point[], radius: number) {
  const samples = sweep(points, radius);
  const ctx = new OffscreenCanvas(1, 1).getContext("2d")!;
  ctx.lineCap = ctx.lineJoin = "round";
  return (line: Float32Array, width: number) => {
    if (line.length === 6) {
      return samples.some(([x, y]) => Math.hypot(x - line[4], y - line[5]) <= radius + width / 2);
    }
    const curve = new Path2D();
    curve.moveTo(line[4], line[5]);
    for (let i = 6; i < line.length; i += 6) {
      if (Number.isNaN(line[i])) curve.lineTo(line[i + 4], line[i + 5]);
      else curve.bezierCurveTo(line[i], line[i + 1], line[i + 2], line[i + 3], line[i + 4], line[i + 5]);
    }
    ctx.lineWidth = width + 2 * radius;
    return samples.some(([x, y]) => ctx.isPointInStroke(curve, x, y));
  };
}
