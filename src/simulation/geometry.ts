export interface Point {
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

export interface Rect extends Point, Size {}

export interface Circle extends Point {
  radius: number;
}

export const handles = ["n", "ne", "e", "se", "s", "sw", "w", "nw"] as const;
export type Handle = (typeof handles)[number];

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

// All simulation coordinates are local CSS pixels, independent of display DPI.
export function localPoint(client: Point, bounds: Rect, area: Size): Point {
  return {
    x: (client.x - bounds.x) * area.width / bounds.width,
    y: (client.y - bounds.y) * area.height / bounds.height,
  };
}

export function pixelSize(size: Size, pixelRatio: number): Size {
  return {
    width: Math.round(size.width * pixelRatio),
    height: Math.round(size.height * pixelRatio),
  };
}

export function fitCircle(center: Point, radius: number, area: Size): Circle {
  const r = Math.min(radius, area.width / 2, area.height / 2);
  return {
    x: clamp(center.x, r, area.width - r),
    y: clamp(center.y, r, area.height - r),
    radius: r,
  };
}

function minimumSize(area: Size): Size {
  return { width: Math.min(212, area.width), height: Math.min(120, area.height) };
}

export function fitWindow(rect: Rect, area: Size): Rect {
  const min = minimumSize(area);
  const width = clamp(rect.width, min.width, area.width);
  const height = clamp(rect.height, min.height, area.height);
  return {
    x: clamp(rect.x, 0, area.width - width),
    y: clamp(rect.y, 0, area.height - height),
    width,
    height,
  };
}

// Compute each frame from the original bounds so reversing at a limit is stable.
export function dragWindow(start: Rect, delta: Point, handle: Handle | "move", area: Size): Rect {
  if (handle === "move") {
    return fitWindow({ ...start, x: start.x + delta.x, y: start.y + delta.y }, area);
  }

  const min = minimumSize(area);
  let { x, y } = start;
  let right = x + start.width;
  let bottom = y + start.height;
  if (handle.includes("w")) x = clamp(x + delta.x, 0, right - min.width);
  if (handle.includes("n")) y = clamp(y + delta.y, 0, bottom - min.height);
  if (handle.includes("e")) right = clamp(right + delta.x, x + min.width, area.width);
  if (handle.includes("s")) bottom = clamp(bottom + delta.y, y + min.height, area.height);
  return { x, y, width: right - x, height: bottom - y };
}
