// Estimate the paper under each stroke by closing dark gaps smaller than a pen mark.
// A local maximum fills those gaps, then a local minimum puts broad shadows back.
// Transposing on each pass uses the same sliding window for both axes.
function paperBrightness({ data, width, height }: Pick<ImageData, "data" | "width" | "height">) {
  const paper = new Uint8ClampedArray(width * height);
  for (let i = 0; i < paper.length; i++) {
    const offset = 4 * i;
    // Treat transparent pixels in an uploaded PNG as bare white paper.
    paper[i] = 255 - (255 - brightness(data, offset)) * data[offset + 3] / 255;
  }

  const radius = Math.max(8, Math.round(Math.max(width, height) / 32));
  const scratch = new Uint8ClampedArray(paper.length);
  const queue = new Int32Array(Math.max(width, height));
  const pass = (input: Uint8ClampedArray, output: Uint8ClampedArray, columns: number, rows: number, maximum: boolean) => {
    for (let y = 0; y < rows; y++) {
      const start = y * columns;
      let head = 0, tail = 0, next = start;
      for (let x = 0; x < columns; x++) {
        // Keep only candidates for the brightest (or darkest) pixel, in order, so each pixel is visited once.
        const end = start + Math.min(columns, x + radius + 1);
        while (next < end) {
          while (tail > head && (maximum ? input[queue[tail - 1]] <= input[next] : input[queue[tail - 1]] >= input[next])) tail--;
          queue[tail++] = next++;
        }
        while (queue[head] < start + x - radius) head++;
        output[x * rows + y] = input[queue[head]];
      }
    }
  };
  for (const maximum of [true, false]) {
    pass(paper, scratch, width, height, maximum);
    pass(scratch, paper, height, width, maximum);
  }
  return paper;
}

function brightness(data: Uint8ClampedArray, offset: number) {
  return (data[offset] + 2 * data[offset + 1] + data[offset + 2]) / 4;
}

/** Leave transparent paper and dark ink in the photo, returning the ink's bounding box. */
export function removeSignaturePaper(image: Pick<ImageData, "data" | "width" | "height">, threshold: number) {
  const { data, width, height } = image;
  const paper = paperBrightness(image);
  let left = width, right = -1, top = height, bottom = -1;
  for (let i = 0; i < paper.length; i++) {
    const offset = 4 * i;
    // Compare ink with nearby paper instead of absolute white. Don't amplify noise in dark corners.
    const contrast = (paper[i] - brightness(data, offset)) / Math.max(50, paper[i]);
    const opacity = data[offset + 3] / 255 * Math.min(255, Math.max(0, (threshold - 255 * (1 - contrast)) * 4));
    data[offset] = data[offset + 1] = data[offset + 2] = 25;
    data[offset + 3] = opacity;
    if (opacity > 40) {
      const x = i % width, y = Math.floor(i / width);
      left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y);
    }
  }
  if (right - left < 8 || bottom - top < 3) throw new Error("No signature found. Crop closer or increase ink sensitivity.");
  return { left, top, width: right - left + 1, height: bottom - top + 1 };
}
