import { describe, expect, it } from "vitest";
import { defaultPaper, initialPaper } from "./printLayout";

describe("default paper size", () => {
  it("uses A4 outside the Letter regions and Letter where it is standard", () => {
    expect(defaultPaper("DE")).toBe("A4");
    expect(defaultPaper("gb")).toBe("A4");
    expect(defaultPaper("US")).toBe("Letter");
    expect(defaultPaper("")).toBe("Letter");
  });
  it("prefers the paper chosen last, and ignores junk in storage", () => {
    expect(initialPaper("DE", "Legal")).toBe("Legal");
    expect(initialPaper("US", "A4")).toBe("A4");
    expect(initialPaper("DE", "A3")).toBe("A4");
  });
});
