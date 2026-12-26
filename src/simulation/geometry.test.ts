import { describe, expect, it } from "vitest";
import { dragWindow, fitCircle, fitWindow, localPoint, pixelSize } from "./geometry";

const area = { width: 800, height: 500 };
const original = { x: 110, y: 80, width: 320, height: 226 };

describe("desktop coordinates", () => {
  it("converts client coordinates through the desktop offset and CSS scale", () => {
    const box = { x: 14, y: 60, width: 400, height: 250 };
    expect(localPoint({ x: 114, y: 235 }, box, area)).toEqual({ x: 200, y: 350 });
  });

  it.each([1, 1.25, 1.5, 2])("scales backing pixels at %sx without changing pointer units", ratio => {
    const size = { width: 813, height: 501 };
    expect(pixelSize(size, ratio)).toEqual({
      width: Math.round(813 * ratio), height: Math.round(501 * ratio),
    });
    expect(localPoint({ x: 32, y: 88 }, { x: 0, y: 48, ...size }, size)).toEqual({ x: 32, y: 40 });
  });
});

describe("drag constraints", () => {
  it("keeps a moving window above the taskbar without shrinking it", () => {
    expect(dragWindow(original, { x: -900, y: 900 }, "move", area))
      .toEqual({ ...original, x: 0, y: 274 });
  });

  it("keeps the opposite corner anchored at both resize limits", () => {
    expect(dragWindow(original, { x: -300, y: -300 }, "nw", area))
      .toEqual({ x: 0, y: 0, width: 430, height: 306 });
    expect(dragWindow(original, { x: 500, y: 500 }, "nw", area))
      .toEqual({ x: 218, y: 186, width: 212, height: 120 });
    expect(dragWindow(original, { x: 900, y: 900 }, "se", area))
      .toEqual({ ...original, width: 690, height: 420 });
  });

  it("resizes a single side without moving the other three", () => {
    expect(dragWindow(original, { x: 20, y: 500 }, "w", area))
      .toEqual({ ...original, x: 130, width: 300 });
  });

  it("constrains the entire circle, including on very small desktops", () => {
    expect(fitCircle({ x: -4, y: 500 }, 30, area)).toEqual({ x: 30, y: 470, radius: 30 });
    const small = { width: 60, height: 30 };
    expect(fitCircle({ x: 59, y: 26 }, 36, small)).toEqual({ x: 45, y: 15, radius: 15 });
    expect(fitWindow(original, small)).toEqual({ x: 0, y: 0, ...small });
  });
});
