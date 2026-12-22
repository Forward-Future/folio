import { describe, expect, it } from "vitest";
import { removeSignaturePaper } from "./signatureInk";

const width = 160, height = 80;
function photo(pixel: (x: number, y: number) => number[]) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(pixel(x, y), (y * width + x) * 4);
  }
  return { width, height, data, opacity: (x: number, y: number) => data[(y * width + x) * 4 + 3] };
}
const stroke = (x: number, y: number) => x >= 30 && x < 130 && y >= 35 && y < 41;

describe("signature photos", () => {
  it("removes a color cast and uneven light, keeping the same ink across a sharp shadow", () => {
    const image = photo((x, y) => {
      const light = (x < 80 ? 80 : 175) + y / 2;
      return stroke(x, y) ? [8, 12, 35, 255] : [light + 22, light, light - 35, 255];
    });
    expect(removeSignaturePaper(image, 180)).toEqual({ left: 30, top: 35, width: 100, height: 6 });
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (image.opacity(x, y) !== (stroke(x, y) ? 255 : 0)) throw new Error(`Unexpected opacity at ${x}, ${y}`);
      }
    }
  });

  it("does not turn blank shadowed paper into a signature", () => {
    const image = photo((x, y) => [120 + x / 3, 105 + y, 80 + x / 2, 255]);
    expect(() => removeSignaturePaper(image, 180)).toThrow("No signature found");
  });

  it("recovers faint writing when sensitivity increases", () => {
    const faint = () => photo((x, y) => stroke(x, y) ? [150, 150, 150, 255] : [180, 180, 180, 255]);
    expect(() => removeSignaturePaper(faint(), 180)).toThrow("No signature found");
    const image = faint();
    removeSignaturePaper(image, 245);
    expect(image.opacity(55, 36)).toBeGreaterThan(100);
    expect(image.opacity(55, 18)).toBe(0);
  });

  it("keeps the transparent background and soft edges of an uploaded signature", () => {
    const image = photo((x, y) => [0, 0, 0, stroke(x, y) ? (y === 35 ? 100 : 255) : 0]);
    removeSignaturePaper(image, 180);
    expect(image.opacity(55, 35)).toBe(100);
    expect(image.opacity(55, 39)).toBe(255);
    expect(image.opacity(55, 52)).toBe(0);
  });
});
