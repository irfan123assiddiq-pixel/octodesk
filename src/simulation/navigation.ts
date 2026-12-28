import type { Surface } from "./grip";
import { clamp, type Point, type Rect } from "./geometry";

export type Kind = "window" | "title" | "text" | "chat" | "scrollbar" | "taskbar" | "boundary" | "foothold" | "ui" | "free";
export interface Track extends Surface { kind: Kind }
export interface Stop extends Point { track: Track }
export type Link = "along" | "reach" | "jump" | "drop" | "free";
export interface Waypoint extends Stop { via: Link }
export const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
export const horizontal = (s: Track) => s.side === "top" || s.side === "bottom";

export function segment(kind: Kind, windowId: string, side: Track["side"], start: Point, end: Point): Track {
  return { kind, windowId, side, start, end, origin: start };
}

// The side names describe the face the creature holds, so the left wall
// of the work area exposes its right face.
export function boundaries({ x, y, width, height }: Rect, floor: Kind = "boundary"): Track[] {
  const right = x + width, bottom = y + height;
  return [
    segment(floor, "floor", "top", { x, y: bottom }, { x: right, y: bottom }),
    segment("boundary", "ceiling", "bottom", { x, y }, { x: right, y }),
    segment("boundary", "west", "right", { x, y }, { x, y: bottom }),
    segment("boundary", "east", "left", { x: right, y }, { x: right, y: bottom }),
  ];
}

export function trackKey(s: Track) {
  return [s.windowId, s.kind, s.side, s.start.x, s.start.y, s.end.x, s.end.y, s.origin.x, s.origin.y].join(":");
}

export function terrainKey(tracks: Track[]) {
  return tracks.map(trackKey).join("|");
}

// Compare physical spans directly. Confidence and velocity are refreshed
// separately by the tracker and do not invalidate route geometry.
export function sameTerrain(graph:Navigation, tracks:Track[], displays:Rect[]) {
  return displays.length===graph.displays.length && displays.every((s,i)=>{
    const old=graph.displays[i];
    return s.x===old.x && s.y===old.y && s.width===old.width && s.height===old.height;
  }) && tracks.length===graph.tracks.length && tracks.every((t,i)=>{
    const p=graph.tracks[i];
    return p.windowId===t.windowId && p.side===t.side && p.kind===t.kind &&
      t.start.x===p.start.x && t.start.y===p.start.y && t.end.x===p.end.x && t.end.y===p.end.y &&
      t.origin.x===p.origin.x && t.origin.y===p.origin.y;
  });
}

export function contactOffset(s: Track, radius: number) {
  const d = radius * 1.86;
  return {
    x: s.side === "left" ? -d : s.side === "right" ? d : 0,
    y: s.side === "top" ? -d : s.side === "bottom" ? d : 0,
  };
}

interface Arc { duration: number; vx: number; vy: number }
export const gravity = (radius: number) => radius * 44;

// Choose an apex that fits below the ceiling, then solve both legs of
// the parabola. Use the identical solution for planning and traversal.
export function jumpArc(a: Point, b: Point, r: number, ceiling: number): Arc | undefined {
  const dx = b.x - a.x;
  if (Math.abs(dx) > r * 10 || a.y - b.y > r * 6 || b.y - a.y > r * 9) return;
  const g = gravity(r);
  const apex = Math.max(ceiling, Math.min(a.y, b.y) - r * 1.55);
  if (apex > Math.min(a.y, b.y) - .25 * r) return;
  const up = Math.sqrt(2 * (a.y - apex) / g);
  const down = Math.sqrt(2 * (b.y - apex) / g);
  const duration = up + down;
  // The launch and impact velocities include the horizontal component.
  if (Math.abs(dx / duration) > r * 18 || Math.hypot(dx/duration, g*Math.max(up, down)) > 24*r) return;
  return { duration, vx: dx / duration, vy: -g * up };
}

interface Edge { index: number; cost: number; via: Link }
export interface Route { destination: Stop; cost: number; path: () => Waypoint[] }

export class Navigation {
  readonly nodes: Stop[] = [];
  private readonly links: Edge[][] = [];
  private readonly buckets = new Map<string, number[]>();
  private readonly nodeKeys: string[] = [];
  private readonly byKey = new Map<string,Track>();
  private readonly drops: [number, number][] = [];
  readonly ceiling: number;
  readonly keys = new Set<string>();

  constructor(readonly area: Rect, readonly radius: number, readonly tracks: Track[],
    readonly seekWindows = false, readonly displays: Rect[] = [area]) {
    this.ceiling = area.y + radius * 1.7;
    // Sample only usable spans. Short footholds get a single midpoint.
    for (const track of tracks) {
      const key = trackKey(track);
      this.keys.add(key);
      this.byKey.set(key,track);
      const d = contactOffset(track, radius);
      const xAxis = horizontal(track);
      const axis = xAxis ? "x" : "y";
      const extent = xAxis ? area.width : area.height;
      const start = Math.max(area[axis] + radius * 1.85, track.start[axis]);
      const end = Math.min(area[axis] + extent - radius * 1.85, track.end[axis]);
      if (end - start < radius * .55) continue;
      const count = Math.min(track.windowId.startsWith("uia/") ? 3 : Infinity, Math.floor((end - start) / (radius * 3.2)));
      const inset = Math.min(radius * .55, (end - start) / 2);
      for (let i = 0; i <= count; i++) {
        const node = { x: track.start.x + d.x, y: track.start.y + d.y, track };
        node[axis] = count ? start + inset + (end - start - inset * 2) * i / count : (start + end) / 2;
        if (node.x < area.x + radius * 1.8 || node.x > area.x + area.width - radius * 1.8 ||
          node.y < this.ceiling || node.y > area.y + area.height - radius * 1.8) continue;
        // The union of offset displays can contain invisible corners.
        if (displays.length > 1 && !displays.some(b =>
          node.x >= b.x + radius*1.7 && node.x <= b.x+b.width-radius*1.7 &&
          node.y >= b.y + radius*1.7 && node.y <= b.y+b.height-radius*1.7)) continue;
        this.nodes.push(node);
      }
    }
    // Isolated floating windows can be too high to jump onto from the floor.
    // Link release points on the ceiling to the first actual surface below.
    if (seekWindows && displays.length === 1) this.nodes.forEach((node, index) => {
      if (node.track.windowId !== "ceiling") return;
      const landing = this.landing(node, area.y + area.height);
      if (!landing || (landing.track.kind !== "window" && landing.track.kind !== "title")) return;
      this.drops.push([index, this.nodes.length]);
      this.nodes.push(landing);
    });
  }

  // Most scanner updates happen in the middle of a stride. Only construct
  // the surface graph when a decision actually needs surface connections.
  private buildIndex() {
    const cell=this.radius*10;
    this.nodes.forEach((n,i)=>{
      this.nodeKeys.push(trackKey(n.track));
      const key=Math.floor(n.x/cell)+","+Math.floor(n.y/cell);
      const bucket=this.buckets.get(key);
      if (bucket) bucket.push(i);
      else this.buckets.set(key,[i]);
    });
  }

  // Only expand nodes actually reached within the current route budget.
  // Cache their adjacency for subsequent decisions on the same layout.
  private neighbors(i:number) {
    if (this.links[i]) return this.links[i];
    this.links[i]=[];
    const cell=this.radius*10;
    const p=this.nodes[i], x=Math.floor(p.x/cell), y=Math.floor(p.y/cell);
    for (let dx=-1;dx<=1;dx++) for (let dy=-1;dy<=1;dy++) {
      const bucket=this.buckets.get((x+dx)+","+(y+dy));
      if (bucket) for (const j of bucket) if (i!==j) this.connect(i,j);
    }
    for (const [from,index] of this.drops) if (from===i) {
      this.links[i].push({index,cost:(this.nodes[index].y-p.y)*.4+this.radius*2,via:"drop"});
    }
    return this.links[i];
  }

  private connect(i: number, j: number) {
    const a = this.nodes[i], b = this.nodes[j];
    const dx=Math.abs(a.x-b.x), dy=b.y-a.y;
    if (dx>10*this.radius || dy < -6.4*this.radius || dy>9*this.radius) return;
    const length = distance(a, b);
    if (a.track === b.track) {
      if (length <= this.radius * 6.4) this.links[i].push({ index: j, cost: length, via: "along" });
    } else if (length <= this.radius * 2.6) {
      this.links[i].push({ index: j, cost: length + this.radius, via: "reach" });
    } else if (jumpArc(a, b, this.radius, this.ceiling)) {
      this.links[i].push({ index: j, cost: length + this.radius * 4, via: "jump" });
    }
  }

  // Dijkstra from an arbitrary landing point, including between two samples.
  routes(start: Stop, budget = Infinity, goal?:Stop): Route[] {
    if (!this.nodeKeys.length) this.buildIndex();
    const home = trackKey(start.track);
    const costs = this.nodes.map((n,i) => this.nodeKeys[i] === home
      && distance(n, start) < 6.5 * this.radius ? distance(n, start) : Infinity);
    const parents = new Int32Array(costs.length).fill(-1);
    const via: Link[] = new Array(costs.length).fill("along");
    const visited = new Uint8Array(costs.length);
    const routes: Route[] = [];
    while (true) {
      let i = -1;
      for (let j = 0; j < costs.length; j++) {
        if (!visited[j] && costs[j] < (i < 0 ? Infinity : costs[i])) i = j;
      }
      if (i < 0 || costs[i] > budget) break;
      visited[i]=1;
      if (!goal || this.nodes[i]===goal) routes.push({ destination: this.nodes[i], cost: costs[i], path: () => {
        const steps: Waypoint[] = [];
        for (let j = i; j >= 0; j = parents[j]) steps.push({ ...this.nodes[j], via: via[j] });
        return steps.reverse();
      } });
      if (this.nodes[i]===goal) break;
      for (const edge of this.neighbors(i)) {
        const cost = costs[i] + edge.cost;
        if (cost >= costs[edge.index]) continue;
        costs[edge.index] = cost;
        parents[edge.index] = i;
        via[edge.index] = edge.via;
      }
    }
    return routes;
  }

  landing(from: Point, nextY: number, skip?: string, nextX=from.x, lostId?:string, clearY=-Infinity): Stop | undefined {
    let landing: Stop | undefined;
    if (nextY<=from.y) return;
    for (const track of this.tracks) {
      if (track.side !== "top" || track.windowId===lostId || track.object?.visible===false) continue;
      if (skip && trackKey(track) === skip) continue;
      const y = track.start.y - this.radius * 1.86;
      // Multiple detectors can describe a single ledge. Clear the failed
      // contact before accepting another object occupying those same pixels.
      if (y<=clearY && track.kind!=="boundary" && track.kind!=="taskbar") continue;
      if (y < this.ceiling || y < from.y - .001 || y > nextY || (landing && y >= landing.y)) continue;
      const x=from.x+(nextX-from.x)*(y-from.y)/(nextY-from.y);
      if (x<track.start.x || x>track.end.x) continue;
      landing = { track, x, y };
    }
    return landing;
  }

  // A local scan may extend or trim a ledge. Resolve each contact against
  // the surviving span, without translating the contact to its new end.
  retain(stop: Stop): boolean {
    const old = stop.track;
    if (old.windowId==="display-floor") return this.displays.some(b=>b.y+b.height===old.start.y &&
      stop.x>=b.x && stop.x<=b.x+b.width);
    if (old.kind === "free") return this.displays.some(b => stop.x >= b.x && stop.x <= b.x+b.width &&
      stop.y >= b.y && stop.y <= b.y+b.height);
    const match=this.byKey.get(trackKey(old));
    if (match) {
      if (old.object) stop.track=match;
      return true;
    }
    if (old.object || ["window","title","text","chat","ui","scrollbar"].includes(old.kind)) {
      const axis = horizontal(old) ? "x" : "y";
      const cross = axis === "x" ? "y" : "x";
      for (const t of this.tracks) {
        if (t.windowId !== old.windowId || t.side !== old.side || t.kind !== old.kind) continue;
        const point = stop[axis] - old.origin[axis] + t.origin[axis];
        if (point < t.start[axis] || point > t.end[axis]) continue;
        stop[axis] = point;
        stop[cross] += t.start[cross] - old.start[cross];
        stop.track = t;
        return true;
      }
      return false;
    }
    if (old.kind !== "foothold") return false;
    const axis = horizontal(old) ? "x" : "y";
    const current = this.tracks.find(t => t.kind === old.kind && t.windowId === old.windowId &&
      t.side === old.side && t.start[axis] <= stop[axis] && stop[axis] <= t.end[axis]);
    if (!current) return false;
    stop.track = current;
    return true;
  }

  inside(point: Point): Point {
    const { x, y, width, height } = this.area;
    const margin = this.radius * 1.85;
    return { x: clamp(point.x, x + margin, x + width - margin),
      y: clamp(point.y, this.ceiling, y + height - margin) };
  }
}
