import type { Point, Rect } from "./simulation/geometry";
import { boundaries, segment, type Track } from "./simulation/navigation";
import { visibleEdges } from "./simulation/edges";
import type { Surface } from "./simulation/grip";

/** Physical virtual-desktop pixels. Zero is frontmost across both lists. */
export interface DesktopFrame {
  id?: string;
  bounds: Rect;
  zOrder: number;
  edges?: {side: Track["side"]; line: number; start: number; end: number; title: boolean}[];
}

/** A physical-pixel span. Vertical rails have zero width and a positive height. */
export interface VisualFoothold {
  x: number;
  y: number;
  width: number;
  height?: number;
}

export interface DetectedBox {
  bounds: Rect;
  line?: boolean;
  role?: string;
  parent?: string | null;
  runtime?: string | null;
  shape?: number;
  contour?: [number, number][];
}

export interface DesktopGeometry {
  timings?: {scan:number; ui:number; capture:number; move:number};
  monitors?: Rect[];
  automation?: boolean;
  ui?: DetectedBox[];
  uiSample?: number;
  workArea?: Rect | null;
  taskbarSide?: Track["side"] | null;
  cursor?: Point | null;
  primaryDown?: boolean;
  rapid?: boolean;
  smartTerrain?: boolean;
  overlay: Rect | null;
  terrain: {
    sample?: number;
    features?: DetectedBox[];
    footholds: VisualFoothold[];
    rgb: [number, number, number];
  } | null;
  windows: DesktopFrame[];
  taskbars: DesktopFrame[];
}

class DesktopFeed extends EventTarget {
  current?: DesktopGeometry;

  receive = (snapshot: DesktopGeometry) => {
    this.current = snapshot;
    this.dispatchEvent(new Event("change"));
  };
}

export const desktopFeed = new DesktopFeed();

export function terrainStatus(snapshot?: DesktopGeometry) {
  const status = snapshot?.automation ? "UIA " + (snapshot.ui?.length ?? 0) + " · " : "UIA off · ";
  if (!snapshot?.smartTerrain) return status + "Smart Terrain off";
  if (!snapshot.terrain) return status + "Smart Terrain unavailable";
  const count = snapshot.terrain.footholds.length;
  return status + "Smart Terrain · " + count + (count === 1 ? " stable edge" : " stable edges") +
    " · " + (snapshot.terrain.features?.length ?? 0) + " shapes";
}

/** Convert real geometry to world-space tracks. No semantic guesses about app content. */
export function nativeTracks(desktop: DesktopGeometry, box: Rect, radius = 0): Track[] {
  const bars = new Set(desktop.taskbars);
  const windows = [...desktop.windows, ...desktop.taskbars]
    .filter(({ bounds: b }) => b.x < box.x + box.width && b.x + b.width > box.x &&
      b.y < box.y + box.height && b.y + b.height > box.y)
    .sort((a, b) => b.zOrder - a.zOrder)
    .map(frame => {
      const { x, y, width, height } = frame.bounds;
      return { id: frame.id ?? [x, y, width, height].join("/"), state: "open" as const,
        bounds: frame.bounds, bar: bars.has(frame), edges: frame.edges };
    });
  const tracks: Track[] = [];
  if (windows.every(w => w.edges)) {
    for (const w of windows) {
      for (const {side, line, start, end, title} of w.edges!) {
        const flat = side === "top" || side === "bottom";
        const lo = flat ? box.x : box.y;
        const hi = lo + (flat ? box.width : box.height);
        const from = Math.max(lo, start), to = Math.min(hi, end);
        const cross = flat ? box.y : box.x;
        if (from >= to || line < cross || line > cross + (flat ? box.height : box.width)) continue;
        const point = (v: number) => flat ? {x:v, y:line} : {x:line, y:v};
        // A maximized window can leave no room above its caption. Inky can
        // still grip the underside of the visible title bar.
        const face = title && line - box.y < 3.56 * radius ? "bottom" : side;
        tracks.push({kind: w.bar ? "taskbar" : title ? "title" : "window",
          windowId: w.id + (title ? "/title" : ""), origin: w.bounds,
          side: face, start: point(from), end: point(to)});
      }
    }
  } else {
    // Older geometry-only feeds do not publish exposed spans.
    for (const edge of visibleEdges(windows)) {
      const w = windows.find(w => w.id === edge.windowId)!;
      tracks.push({ ...edge, origin: w.bounds, kind: w.bar ? "taskbar" : "window" });
    }
  }
  if (desktop.workArea) {
    const dock = desktop.taskbarSide === undefined && desktop.taskbars.some(({ bounds: b }) =>
      Math.abs(b.y - box.y - box.height) <= 2 && b.x < box.x + box.width && b.x + b.width > box.x)
      ? "bottom" : desktop.taskbarSide;
    const border = dock && {bottom: "floor", top: "ceiling", left: "west", right: "east"}[dock];
    for (const track of boundaries(desktop.workArea)) {
      if (track.windowId === border) track.kind = "taskbar";
      tracks.push(track);
    }
  }
  for (const {bounds, line} of desktop.ui ?? []) {
    const {x,y,width,height} = bounds;
    const id = "uia/" + [x,y,width,height].join("/");
    const rail = !line && height > 3*width;
    const start = {x, y:rail ? y : y+height};
    const end = {x:rail ? x : x+width, y:y+height};
    const kind = line ? "text" : rail ? "scrollbar" : "ui";
    const sides: Track["side"][] = rail ? ["left","right"] : ["top","bottom"];
    for (const side of sides) tracks.push({...segment(kind,id,side,start,end),twoSided:true});
  }
  for (const {x, y, width, height = 0} of desktop.terrain?.footholds ?? []) {
    const flat = width > 0;
    if (flat === (height > 0)) continue;
    const cross = flat ? y : x;
    const lo = flat ? box.x : box.y;
    const from = Math.max(lo, flat ? x : y);
    const to = Math.min(lo + (flat ? box.width : box.height), flat ? x + width : y + height);
    const near = flat ? box.y : box.x;
    if (from >= to || cross < near || cross > near + (flat ? box.height : box.width)) continue;
    // Both faces share a fixed world origin. When the crop slides along a
    // line, its endpoints may move without carrying any attached tips.
    const point = (v: number) => flat ? {x:v, y} : {x, y:v};
    const id = (flat ? "patch/h/" : "patch/v/") + cross;
    const sides: Track["side"][] = flat ? ["top", "bottom"] : ["left", "right"];
    for (const side of sides) {
      tracks.push({ ...segment("foothold", id, side, point(from), point(to)),
        origin: point(0), twoSided: true });
    }
  }
  return tracks;
}

export function projectTracks(tracks: Track[], box: Rect, size: number): Surface[] {
  const scale = size / box.width;
  const local = (p: Point) => ({ x: (p.x - box.x) * scale, y: (p.y - box.y) * scale });
  return tracks.filter(t => t.start.x <= box.x + box.width && t.end.x >= box.x &&
    t.start.y <= box.y + box.height && t.end.y >= box.y).map(t => ({
    ...t, start: local(t.start), end: local(t.end), origin: local(t.origin),
  }));
}

export function localSurfaces(desktop: DesktopGeometry | undefined, size: number): Surface[] {
  const box = desktop?.overlay;
  if (!desktop || !box || box.width <= 0) return [];
  return projectTracks(nativeTracks(desktop, desktop.workArea ?? box, box.width * 9/size), box, size);
}
