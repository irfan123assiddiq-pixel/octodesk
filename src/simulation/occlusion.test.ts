import { expect, it } from "vitest";
import { visibleRegions } from "./occlusion";

const frame = (zOrder: number, x: number, y: number, width = 100, height = 100) =>
  ({ zOrder, bounds: { x, y, width, height } });
const target = frame(3, -50, -50);

it("subtracts overlapping foreground frames and a taskbar only once", () => {
  const regions = visibleRegions(target, {
    windows: [frame(0, -100, -50), frame(1, -25, -50, 50, 50), target, frame(4, -50, -50)],
    taskbars: [frame(2, -50, 40, 100, 10)],
  });
  expect(regions.reduce((sum, r) => sum + r.width * r.height, 0)).toBe(3250);
});

it("keeps touching rectangles and ignores lower windows", () => {
  expect(visibleRegions(target, { windows: [frame(1, 50, -50), target, frame(4, -50, -50)], taskbars: [] }))
    .toEqual([target.bounds]);
});

it("removes a completely covered window", () => {
  expect(visibleRegions(target, { windows: [frame(0, -50, -50), target], taskbars: [] })).toEqual([]);
});
