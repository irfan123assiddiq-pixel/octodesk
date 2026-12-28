import type { WindowSnapshot } from "./desktop";
import type { WorldObject } from "./world";
import { visibleEdges, type VisibleEdge } from "./edges";
import { clamp, type Circle, type Point } from "./geometry";

export interface Surface extends VisibleEdge {
  origin: Point;
  twoSided?: boolean;
  object?: WorldObject;
}

export interface Grip {
  windowId: VisibleEdge["windowId"];
  side: VisibleEdge["side"];
  offset: number;
}

// Rebuild only when the mock windows change. The offset is relative to the
// whole window so occlusion splitting an edge never slides a resting tip.
export function gripSurfaces(windows: WindowSnapshot[]): Surface[] {
  return visibleEdges(windows).map(edge => ({
    ...edge, origin: windows.find(win => win.id === edge.windowId)!.bounds,
  }));
}

function axis(side: Surface["side"]) {
  return side === "top" || side === "bottom" ? "x" : "y";
}

export function findGrip(surfaces: readonly Surface[], tip: Point, radius: number, body?: Point,
  reach?: Circle): Grip | undefined {
  let grip: Grip | undefined;
  for (const { start, end, windowId, side, origin, twoSided, object } of surfaces) {
    if (object?.visible===false || tip.x+radius<start.x || tip.x-radius>end.x ||
        tip.y+radius<start.y || tip.y-radius>end.y) continue;
    const along = axis(side);
    if (twoSided && body) {
      // A curling tip can cross its own root. Use the body's approach
      // side so that one curled arm cannot flip the entire pose.
      const face = along === "x" ? (body.y < start.y ? "top" : "bottom")
        : (body.x < start.x ? "left" : "right");
      if (side !== face) continue;
    }
    let lo = start[along], hi = end[along];
    if (reach) {
      // A ledge may cross the arm's reach even when the projection of
      // the preferred tip lies beyond it. Plant on the reachable portion.
      const across = along === "x" ? "y" : "x";
      const delta = start[across]-reach[across];
      if (Math.abs(delta) > reach.radius) continue;
      const half = Math.sqrt(reach.radius**2 - delta**2);
      lo = Math.max(lo, reach[along]-half);
      hi = Math.min(hi, reach[along]+half);
      if (lo > hi) continue;
    }
    const value = clamp(tip[along], lo, hi);
    const across = along === "x" ? "y" : "x";
    const gap = Math.hypot(value - tip[along], start[across] - tip[across]);
    if (gap <= radius) {
      radius = gap;
      grip = { windowId, side, offset: value - origin[along] };
    }
  }
  return grip;
}

export function anchorOn(surface:Surface, grip:Grip):Point|undefined {
  if (grip.windowId !== surface.windowId || grip.side !== surface.side) return;
  const along=axis(surface.side);
  const value=surface.origin[along]+grip.offset;
  if (value<surface.start[along] || value>surface.end[along]) return;
  return along==="x" ? {x:value,y:surface.start.y} : {x:surface.start.x,y:value};
}

export function gripPoint(surfaces: readonly Surface[], grip: Grip): Point | undefined {
  for (const surface of surfaces) {
    const anchor=anchorOn(surface,grip);
    if (anchor) return anchor;
  }
}
