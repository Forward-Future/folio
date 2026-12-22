import { expect, it } from "vitest";
import { keepStrokes, sweep } from "./inkEraser";

it("keeps the samples and curves of every untouched stroke in the group, in order", () => {
  const paths = {
    points: [1, 2, 3].map(x => new Float32Array([x, x])),
    lines: [1, 2, 3].map(x => new Float32Array([NaN, NaN, NaN, NaN, x, x])),
  };
  const kept = keepStrokes(paths, line => line[4] === 2);
  expect(kept.points).toEqual([paths.points[0], paths.points[2]]);
  expect(kept.lines).toEqual([paths.lines[0], paths.lines[2]]);
  expect(keepStrokes(paths, () => true)).toEqual({ points: [], lines: [] });
  expect(paths.points).toHaveLength(3);
  expect(paths.lines).toHaveLength(3);
});

it("hits taps and covers fast drags even with widely spaced or repeated events", () => {
  expect(sweep([[15, 20], [15, 20]], 6)).toEqual([[15, 20]]);
  const samples = sweep([[1, 2], [81, 62], [81, 51]], 6);
  expect(samples[0]).toEqual([1, 2]);
  expect(samples).toContainEqual([81, 62]);
  expect(samples.at(-1)).toEqual([81, 51]);
  for (let i = 1; i < samples.length; i++) {
    expect(Math.hypot(samples[i][0] - samples[i - 1][0], samples[i][1] - samples[i - 1][1])).toBeLessThanOrEqual(6);
  }
});
