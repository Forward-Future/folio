import { describe, expect, it } from "vitest";
import type { EditTarget } from "./contentEditor.worker";
import { isCentered, lineMiddle } from "./linePlacement";
import { isUnreadableText } from "./textDirection";

const line = (label: string, extra: Partial<EditTarget> = {}): EditTarget => ({
  index: 0, end: 0, kind: "text", label, box: [10, 18, 50, 34],
  style: { origin: [10, 20], axis: [1, 0], size: 12, flags: 0, bold: false, color: "rgb(0 0 0)" }, ...extra,
});

describe("replacement line placement", () => {
  it("centers unreadable lines and their replacements only", () => {
    expect(isCentered(line("\u0001\u0002"))).toBe(true);
    expect(isCentered(line("73.25", { centered: true }))).toBe(true);
    expect(isCentered(line("Total", { fitted: { width: 40, baseline: 3 } }))).toBe(false);
    expect(isCentered(line("Total"))).toBe(false);
  });
  it("finds the middle of the line on its baseline", () => {
    expect(lineMiddle(line("x"))).toEqual([30, 20]);
  });
  it("uses a redrawn line's own width", () => {
    expect(lineMiddle(line("x", { fitted: { width: 30, baseline: 3 } }))).toEqual([25, 20]);
  });
  it("does not treat tabs as unreadable", () => {
    expect(isUnreadableText("Name:\tValue")).toBe(false);
    expect(isUnreadableText("\u0006\u0090")).toBe(true);
  });
  it("follows a vertical baseline", () => {
    const style = { ...line("x").style!, origin: [20, 10], axis: [0, 1] };
    expect(lineMiddle(line("x", { box: [8, 10, 24, 50], style }))).toEqual([20, 30]);
  });
});
