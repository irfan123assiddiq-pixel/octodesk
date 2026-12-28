import type { DesktopFrame, DesktopGeometry } from "../desktopGeometry";
import type { Rect } from "./geometry";

function subtract(rect: Rect, cover: Rect): Rect[] {
  const { x, y, width, height } = rect;
  const left = Math.max(x, cover.x);
  const top = Math.max(y, cover.y);
  const right = Math.min(x + width, cover.x + cover.width);
  const bottom = Math.min(y + height, cover.y + cover.height);
  if (right <= left || bottom <= top) return [rect];
  return [
    { x, y, width, height: top - y },
    { x, y: bottom, width, height: y + height - bottom },
    { x, y: top, width: left - x, height: bottom - top },
    { x: right, y: top, width: x + width - right, height: bottom - top },
  ].filter(piece => piece.width > 0 && piece.height > 0);
}

/** Compute on demand, without changing the raw enumeration. */
export function visibleRegions(frame: DesktopFrame, desktop: Pick<DesktopGeometry, "windows" | "taskbars">): Rect[] {
  let regions = [frame.bounds];
  for (const other of [...desktop.windows, ...desktop.taskbars]) {
    if (other.zOrder < frame.zOrder) {
      regions = regions.flatMap(rect => subtract(rect, other.bounds));
    }
  }
  return regions;
}
