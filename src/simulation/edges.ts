import type { WindowSnapshot } from "./desktop";
import type { Point } from "./geometry";

export interface VisibleEdge {
  windowId: string;
  side: "top" | "right" | "bottom" | "left";
  start: Point;
  end: Point;
}

type Span = [number, number];

function subtract(spans: Span[], from: number, to: number): Span[] {
  const result: Span[] = [];
  for (const [a, b] of spans) {
    if (to <= a || from >= b) {
      result.push([a, b]);
    } else {
      if (a < from) result.push([a, from]);
      if (b > to) result.push([to, b]);
    }
  }
  return result;
}

/** Visible portions of the rectangular window borders, in work-area coordinates. */
export function visibleEdges(windows: (Pick<WindowSnapshot, "bounds" | "state"> & { id: string })[]): VisibleEdge[] {
  const open = windows.filter(win => win.state === "open");
  const edges: VisibleEdge[] = [];
  open.forEach(({ id, bounds }, index) => {
    const { x, y, width, height } = bounds;
    const above = open.slice(index + 1);

    function add(side: VisibleEdge["side"], line: number) {
      const horizontal = side === "top" || side === "bottom";
      const leading = side === "top" || side === "left";
      const point = (n: number) => horizontal ? { x: n, y: line } : { x: line, y: n };
      let spans: Span[] = horizontal ? [[x, x + width]] : [[y, y + height]];

      for (const { bounds: cover } of above) {
        const near = horizontal ? cover.y : cover.x;
        const far = near + (horizontal ? cover.height : cover.width);
        // Check the inside of the border. Touching from outside leaves it visible.
        if (leading ? near <= line && line < far : near < line && line <= far) {
          const from = horizontal ? cover.x : cover.y;
          spans = subtract(spans, from, from + (horizontal ? cover.width : cover.height));
        }
      }
      for (const [a, b] of spans) {
        edges.push({ windowId: id, side, start: point(a), end: point(b) });
      }
    }

    add("top", y);
    add("right", x + width);
    add("bottom", y + height);
    add("left", x);
  });
  return edges;
}
