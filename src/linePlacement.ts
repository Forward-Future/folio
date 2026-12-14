import type { EditTarget } from "./contentEditor.worker";
import { isUnreadableText } from "./textDirection";

/** A redrawn line has its own width, so it keeps the middle of the line it replaces rather than its left edge. */
export function isCentered(target: EditTarget) {
  return !!target.centered || isUnreadableText(target.label);
}

/** The point on the line's baseline halfway across it, in unrotated PDF coordinates. */
export function lineMiddle({ box, style, fitted }: EditTarget): [number, number] {
  const [x, y] = style!.origin, [a, b] = style!.axis;
  if (fitted) return [x + a * fitted.width / 2, y + b * fitted.width / 2];
  const along = (((box[0] + box[2]) / 2 - x) * a + ((box[1] + box[3]) / 2 - y) * b) / (a * a + b * b);
  return [x + a * along, y + b * along];
}
