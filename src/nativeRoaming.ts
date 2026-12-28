import { invoke } from "@tauri-apps/api/core";
import { projectTracks, type DesktopGeometry } from "./desktopGeometry";
import { DesktopWorld } from "./simulation/world";
import type { Circle, Point, Rect, Size } from "./simulation/geometry";
import type { Timings } from "./pacing";
import { distance, Navigation, sameTerrain } from "./simulation/navigation";
import { Roamer } from "./simulation/roaming";
import { OVERLAY_GRID as GRID, UNIT } from "./view/octopus";

const center = (b: Rect) => ({ x: b.x + b.width / 2, y: b.y + b.height * (GRID / 2 - 4) / GRID });

function union(screens: Rect[]) {
  const x = Math.min(...screens.map(s=>s.x)), y = Math.min(...screens.map(s=>s.y));
  return {x,y,width:Math.max(...screens.map(s=>s.x+s.width))-x,
    height:Math.max(...screens.map(s=>s.y+s.height))-y};
}

export interface Diagnostics {
  passThrough?: boolean;
  noCursor?: boolean;
  noMove?: boolean;
  noUia?: boolean;
  noCapture?: boolean;
  noScan?: boolean;
}

// Body, joints and terrain share physical desktop pixels. Convert to a
// local grid only for the stationary preview and final sprite raster.
export class NativeRoaming {
  readonly world=new DesktopWorld();
  rates = {scan:0, ui:0, capture:0};
  private started=0;
  private counts = {scan:0,ui:0,capture:0};
  private uiSample?:number;
  private visualSample?:number;
  ai?: Roamer;
  box?: Rect;
  timings?: Timings;
  private pendingSince = 0;
  private cursor?: Point;
  private lastSnapshot = 0;
  private lastStep = 0;
  private lastMove = -Infinity;
  private rapid = false;
  private policy: Diagnostics = {};
  readonly offset = { x:0, y:0 };
  private pressed = false;
  private busy = false;
  private resync = false;
  private manualUntil = 0;

  configure(next: Diagnostics) {
    if ((this.policy.noMove && !next.noMove) || !!next.noScan !== !!this.policy.noScan) this.resync=true;
    if (next.noCursor || next.noScan) {
      this.pressed=this.rapid=false;
      this.cursor=undefined;
    }
    this.policy=next;
    this.offset.x=this.offset.y=0;
  }

  manual() {
    this.manualUntil = performance.now() + 2300;
    this.resync = true;
  }

  receive(desktop: DesktopGeometry, now = performance.now()) {
    const { workArea, overlay } = desktop;
    if (!workArea || !overlay || overlay.width <= 0 || overlay.height <= 0 || workArea.width < overlay.width ||
        workArea.height < overlay.height) {
      this.ai = this.box = undefined;
      this.world.clear();
      return;
    }
    this.cursor = this.policy.noCursor || this.policy.noScan ? undefined : desktop.cursor ?? undefined;
    this.pressed = !this.policy.noCursor && !this.policy.noScan && !!desktop.primaryDown;
    this.rapid = !!this.cursor && !!desktop.rapid;
    this.lastSnapshot = now;
    if (!this.started) this.started=now;
    if (!this.policy.noScan) this.counts.scan++;
    else this.rates={scan:0,ui:0,capture:0};
    if (desktop.uiSample && this.uiSample!==desktop.uiSample) this.counts.ui++;
    if (desktop.terrain?.sample && this.visualSample!==desktop.terrain.sample) this.counts.capture++;
    this.uiSample=desktop.uiSample;
    this.visualSample=desktop.terrain?.sample;
    const seconds=(now-this.started)/1000;
    if (seconds>=1) {
      for (const key of ["scan","ui","capture"] as const) this.rates[key]=Math.round(this.counts[key]/seconds);
      this.counts={scan:0,ui:0,capture:0};
      this.started=now;
    }
    const radius = overlay.width / GRID * UNIT;
    const displays = desktop.monitors?.length ? desktop.monitors : [workArea];
    const area = union(displays);
    const tracks = this.world.scan(desktop,area,radius,now);
    const build = () => {
      const started = this.timings && performance.now();
      const graph = new Navigation(area,radius,tracks,true,displays);
      if (this.timings && started!==undefined) {
        this.timings.rebuilds++;
        this.timings.navigation+=performance.now()-started;
      }
      return graph;
    };
    if (!this.ai || !this.box || this.ai.graph.radius !== radius) {
      const graph = build();
      if (this.ai) {
        this.ai.resize(graph, center(overlay));
        this.resync = false;
      }
      else {
        this.ai = new Roamer(graph, center(overlay));
        this.ai.place(center(overlay), .45);
        this.ai.startAtDock();
      }
      this.box = { ...overlay };
      this.lastStep = now;
    } else if (!sameTerrain(this.ai.graph, tracks, displays)) {
      this.ai.updateGraph(build(),this.world.removed);
    } else {
      // Preserve cached route links on unchanged scans, but always refresh
      // confidence, attention and object references.
      const graph=this.ai.graph;
      tracks.forEach((t,i)=>{graph.tracks[i].object=t.object;});
      this.ai.updateGraph(graph,this.world.removed);
    }
    // Scanner snapshots can lag behind an acknowledged move. Adopt an
    // external change once motion stops, or immediately after a rejected step.
    if (!this.busy && (this.resync || now < this.manualUntil ||
        (now - this.lastMove > 240 && distance(this.box, overlay) > 1))) {
      this.box = { ...overlay };
      this.ai.place(center(overlay), .6);
      if (now >= this.manualUntil) this.ai.startAtDock();
      this.resync = false;
    }
  }

  get drive() {
    return performance.now() < this.manualUntil ? undefined : this.ai;
  }

  get surfaces() {
    return this.ai && this.box ? projectTracks(this.ai.graph.tracks, this.box, GRID) : [];
  }

  get focus(): Point | undefined {
    const target = this.ai?.activity.includes("cursor") || this.ai?.state === "startled"
      ? this.cursor : this.ai?.path[0];
    const box = this.box;
    if (target && box) return { x: (target.x-box.x)*GRID/box.width, y: (target.y-box.y)*GRID/box.height };
  }

  get needsResync() { return this.resync; }

  resume(now:number) {
    this.lastStep=now;
  }

  async step(now = performance.now(), paintMove?:()=>(Circle & Size & {rows:number[]})|undefined) {
    const { ai, box } = this;
    const dt = (now - this.lastStep) / 1000;
    this.lastStep = now;
    if (!ai || !box) return;
    if (!this.policy.noScan && now - this.lastSnapshot > 500) {
      // Never keep an arm pinned to old content if the scanner goes silent.
      const { graph } = ai;
      const tracks = graph.tracks.filter(t => t.kind !== "foothold" && !t.windowId.startsWith("uia/"));
      if (tracks.length !== graph.tracks.length) {
        ai.updateGraph(new Navigation(graph.area, graph.radius, tracks, true, graph.displays));
      }
      return;
    }
    if (now < this.manualUntil || this.resync || (this.pressed && !ai.respondingToObject)) return;
    // Physics never waits for a normal IPC round trip. The simulation
    // itself is the single latest pose. Suppress obsolete presentations
    // while one move is pending and bound drift if the native side stalls.
    if (this.busy && now-this.pendingSince>65) return false;
    const timing=this.timings;
    const t=timing && performance.now();
    const stepped=ai.advance(dt, this.cursor);
    if (timing && t!==undefined) {
      timing.steps++;
      timing.physics+=performance.now()-t;
    }
    if (this.busy || !stepped) return false;
    const x = Math.round(ai.position.x - box.width / 2);
    const y = Math.round(ai.position.y - box.height * (GRID / 2 - 4) / GRID);
    this.offset.x=this.offset.y=0;
    if (this.policy.noMove || (x === box.x && y === box.y)) return;
    // Present small intermediate steps inside the existing transparent padding.
    // The indexed pixels and their hit mask share the same integer origin.
    // Keep full native cadence for a nearby pointer, moving grips and fast travel.
    const dx=x-box.x, dy=y-box.y;
    const cell=box.width/GRID;
    const nearby=this.cursor && Math.abs(this.cursor.x-box.x-box.width/2)<box.width &&
      Math.abs(this.cursor.y-box.y-box.height/2)<box.height;
    if (now-this.lastMove<32 && !nearby && !this.pressed && !ai.physics.moving && !ai.physics.catching &&
        Math.max(Math.abs(dx),Math.abs(dy)) <= (this.rapid ? 2 : 1)*cell) {
      this.offset.x=Math.round(dx/cell);
      this.offset.y=Math.round(dy/cell);
      return;
    }
    this.busy = true;
    this.pendingSince = now;
    try {
      const hitbox=paintMove?.();
      const start=timing && performance.now();
      const moved = await invoke<boolean>("move_creature", { from: [box.x, box.y], to: [x, y],
        ...(hitbox && {hitbox}) });
      if (timing && start!==undefined) {
        timing.ipc+=performance.now()-start;
        timing.requests++;
      }
      if (box !== this.box) return false;
      if (moved) {
        box.x = x;
        box.y = y;
        this.lastMove = now;
        return true;
      } else {
        this.resync = true;
        return false;
      }
    } catch {
      if (box === this.box) this.resync = true;
      return false;
    } finally {
      this.busy = false;
    }
  }
}
