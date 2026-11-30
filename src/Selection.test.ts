// @vitest-environment jsdom
import { expect, it } from "vitest";
import { selectedPages } from "./Selection";

it("maps a cross-page range to the selected fragment on each physical page", () => {
  const viewer = document.createElement("div");
  viewer.innerHTML = '<div class="page" data-page-number="7"><div class="textLayer"><span>skip start</span></div></div>'
    + '<div class="page" data-page-number="8"><div class="textLayer"><span>end skip</span></div></div>'
    + '<div class="page" data-page-number="9"><div class="textLayer"><span>untouched</span></div></div>';
  const [first, second] = viewer.querySelectorAll("span");
  const range = document.createRange();
  range.setStart(first.firstChild!, 5);
  range.setEnd(second.firstChild!, 3);
  expect(selectedPages(range, viewer)).toEqual([{ page: 7, text: "start" }, { page: 8, text: "end" }]);
});
