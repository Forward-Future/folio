import { describe, expect, it } from "vitest";
import { initialPaper } from "./printLayout";

describe("default paper size", () => {
  it("uses the desktop default until a size is chosen, and falls back to Letter in the browser", () => {
    expect(initialPaper("A4", null)).toBe("A4");
    expect(initialPaper("Letter", null)).toBe("Letter");
    expect(initialPaper()).toBe("Letter");
  });
  it("prefers a saved choice and ignores an invalid one", () => {
    expect(initialPaper("A4", "Legal")).toBe("Legal");
    expect(initialPaper("Letter", "A4")).toBe("A4");
    expect(initialPaper("A4", "Letter")).toBe("Letter");
    expect(initialPaper("A4", "A3")).toBe("A4");
  });
});
