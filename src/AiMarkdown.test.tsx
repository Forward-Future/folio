// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { AiMarkdown } from "./AiMarkdown";

const sources = [{ id: "S1", page: 15, text: "Original passage", recognized: false }];

it("links verified prose references to their pages, including after a split stream delta", () => {
  const parent = document.createElement("div");
  const root = createRoot(parent);
  const onPage = vi.fn();
  const render = (text: string) => act(() => root.render(<AiMarkdown text={text} sources={sources} pages={15} onPage={onPage} />));
  try {
    render("Answer [S");
    expect(parent.querySelector("button")).toBeNull();
    render("Answer [S1]. Again [S1]. [S2] [S01] [s1] (p. 2) `[S1]` [S1](#folio-page-2)");
    expect(parent.querySelectorAll("button")).toHaveLength(2);
    expect(parent.textContent).toContain("[S2]");
    parent.querySelector("button")?.click();
    expect(onPage).toHaveBeenCalledExactlyOnceWith(15);
  } finally {
    act(() => root.unmount());
  }
});

it("keeps historical references usable and ignores out-of-range sources", () => {
  const legacy = renderToStaticMarkup(<AiMarkdown text="Older answer (p. 3), (p. 16)." pages={15} onPage={() => {}} />);
  expect(legacy).toContain("Go to page 3 (unverified reference)");
  expect(legacy).not.toContain("Go to page 16");
  const invalid = renderToStaticMarkup(<AiMarkdown text="Answer [S1] (p. 1)" sources={sources} pages={14} onPage={() => {}} />);
  expect(invalid).not.toContain("<button");
});
