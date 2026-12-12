import { expect, it } from "vitest";
import type { EditTarget } from "./contentEditor.worker";
import { koreanLabels } from "./koreanEditing";

const run = (str: string, x = 50, y = 100) => ({ str, transform: [14,0,0,14,x,y], hasEOL: false });
const target = (label: string): EditTarget => ({
  index: 0, end: 0, kind: "text", label, box: [50,98,210,114],
  style: { origin: [50,100], axis: [1,0], size: 14, flags: 0, bold: false, color: "black" },
});

it("uses matching reader text for misdecoded spaces and punctuation in fragmented Korean lines", () => {
  const line = target("실험几추적藪几모델衷");
  const [edited] = koreanLabels([line], [run("실험"), run(" ", 78), run("추적, 모델.", 82)]);
  expect(edited.label).toBe("실험 추적, 모델.");
  expect(line.label).toBe("실험几추적藪几모델衷");
});

it("leaves real Hanja, changed letters, other lines and ambiguous text alone", () => {
  const line = target("한국韓國");
  for (const runs of [[run("한국韓國")], [run("한국중국")], [run("다른, ")], [run("한국, ", 50, 80)],
    [run("한국, "), run("한국韓國")], [run("한국, 글")], [run("한국"), run(", ", 80, 78)],
    [run("한국"), run(", ", 420, 100)]]) {
    expect(koreanLabels([line], runs)[0]).toBe(line);
  }
  const chinese = target("几何");
  expect(koreanLabels([chinese], [run(" 何")])[0]).toBe(chinese);
});
