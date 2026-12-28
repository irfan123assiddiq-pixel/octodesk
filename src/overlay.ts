import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { emitTo } from "@tauri-apps/api/event";
import { anchors, debugScene } from "./view/roamingDebug";
import { type DesktopGeometry, desktopFeed, localSurfaces, terrainStatus } from "./desktopGeometry";
import { scheduleFrames, Timings, type Preset } from "./pacing";
import { SpriteMask } from "./mask";
import { type Diagnostics, NativeRoaming } from "./nativeRoaming";
import { Octopus } from "./simulation/octopus";
import { drawOctopus, OVERLAY_GRID as GRID, UNIT } from "./view/octopus";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { Circle, Size } from "./simulation/geometry";
import { drawCircle, sizeCanvas } from "./view/canvas";

export interface OverlayStatus {
  diagnostics?: Diagnostics;
  preset?: Preset;
  playground?: boolean;
  inspecting?: boolean;
  testCircle: boolean;
  roaming?: boolean;
  visible: boolean;
  paused: boolean;
}

const native = isTauri();
const canvas = document.querySelector("canvas")!;
const ctx = canvas.getContext("2d", { alpha: true })!;
const closeButton = document.querySelector("button")!;
let active = false;
let diagnostics: Diagnostics = {};
let interactive=true;
let pendingBasics=false;
let nextBasics=0;

// With environmental scanning parked, get only our own bounds and work area
// on entry or after an external move. No window list, visual or UIA queries.
function refreshBasics() {
  if (!diagnostics.noScan || !active || !walker || pendingBasics || performance.now()<nextBasics) return;
  pendingBasics=true;
  nextBasics=performance.now()+200;
  void invoke<DesktopGeometry|null>("overlay_basics").then(snapshot=>{
    if (snapshot && active && diagnostics.noScan && walker) {
      desktopFeed.current=snapshot;
      walker.receive(snapshot);
    }
  }).catch(()=>{}).finally(()=>{pendingBasics=false;});
}
let painted = false;
let testCircle = false;
let mask: Uint8Array | undefined;
const occupancy=new SpriteMask();
let stopFrames: (()=>void) | undefined;
let preset: Preset="balanced";
let timings: Timings | undefined;
let reporting=false;
let pendingMask=false;
let pendingHint=false;
let walker: NativeRoaming | undefined;
let inspecting = false;
let lastReport = 0;
let lastHint = 0;
let hintKey = "";
function rate() {
  const drive=walker?.drive;
  if (!drive) return 10;
  if (drive.physics.moving || drive.physics.catching || drive.physics.holds.some(h=>h.age<.22)) {
    return preset==="eco" ? 30 : 60;
  }
  if (drive.state==="sleep") return 10;
  if (drive.state==="rest") return 15;
  if (drive.state==="observe" && !drive.path.length && preset!=="quality") return preset==="eco" ? 15 : 30;
  return preset==="eco" ? 30 : 60;
}
desktopFeed.addEventListener("change", () => {
  if (!active || diagnostics.noScan || !desktopFeed.current || !walker) return;
  const now=performance.now();
  walker.receive(desktopFeed.current,now);
  if (pendingHint || now-lastHint<165) return;
  const ai=walker.drive;
  const hold=ai?.physics.holds[0];
  const target=hold?.track ?? ai?.path[0]?.track;
  const rect=target?.object?.bounds;
  const probe=hold?.anchor ?? ai?.path[0];
  const point=probe && rect && target?.object?.source!=="window" ?
    [Math.round(Math.max(rect.x,Math.min(rect.x+rect.width-1,probe.x))),
      Math.round(Math.max(rect.y,Math.min(rect.y+rect.height-1,
        target?.object?.line ? rect.y+rect.height/2 : probe.y)))] : null;
  const idle=rate()<=15 && !point;
  const tracking=!!hold && !!point && target?.object?.source==="uia";
  const key=(point?.join()??"")+(idle?"idle":"")+(tracking?"held":"");
  if (key===hintKey) return;
  hintKey=key;
  lastHint=now;
  pendingHint=true;
  void invoke("terrain_interest",{point,idle,tracking}).catch(()=>{hintKey="";})
    .finally(()=>{pendingHint=false;});
});
let previous = 0;
const center = { x: GRID / 2, y: GRID / 2 - 4, radius: UNIT };
const pet = new Octopus(center);
let pointer: { x: number; y: number } | undefined;

// Rust maps these CSS coordinates to the physical window, including on
// displays with fractional scaling. The native input worker owns hit testing.
function publishHitbox(hitbox: (Circle & Size & { rows?: number[] }) | null) {
  if (native && (interactive || !hitbox)) {
    const stats=timings;
    const start=stats && performance.now();
    if (hitbox?.rows) pendingMask=true;
    void invoke("set_overlay_hitbox", { hitbox }).catch(error=>{
      occupancy.invalidate();
      console.error("Cannot update OctoDesk hitbox", error);
    }).finally(()=>{
      if (hitbox?.rows) pendingMask=false;
      if (stats && start!==undefined) {
        stats.ipc+=performance.now()-start;
        stats.requests++;
      }
    });
  }
}

function uploaded() { if (timings) timings.uploads++; }

function paintSprite(publish=true,force=false) {
  const now = performance.now();
  const drive = walker?.drive;
  if (!drive) {
    pet.advance((now - previous) / 1000, center, pointer ?? walker?.focus,
      walker?.ai ? walker.surfaces : localSurfaces(desktopFeed.current, GRID));
  }
  previous = now;
  const pose = (drive?.pet ?? pet).pose;
  const start=timings && performance.now();
  const data = drawOctopus(ctx,pose,GRID,force,timings ? uploaded : undefined, drive ? walker?.offset : undefined);
  if (timings && start!==undefined) {
    timings.frame(now,rate());
    timings.render+=performance.now()-start;
  }
  if (inspecting && !reporting && drive && now - lastReport >= 125) {
    lastReport = now;
    const scene = debugScene(drive, anchors(pose), terrainStatus(desktopFeed.current),walker?.rates);
    scene.performance=timings?.report(now,walker?.world.objects.length??0);
    scene.native=desktopFeed.current?.timings;
    reporting=true;
    void emitTo("navigation", "navigation-frame", scene)
      .catch(error => console.error("Cannot update navigation map", error)).finally(()=>{reporting=false;});
  }
  painted=true;
  if (!interactive) return;
  mask = data;
  const maskStart=timings && performance.now();
  const hitbox=occupancy.update(data,GRID,now);
  if (timings && maskStart!==undefined) timings.mask+=performance.now()-maskStart;
  if (publish && hitbox) publishHitbox(hitbox);
  return hitbox;
}

function paint() {
  const { width, height } = canvas.getBoundingClientRect();
  if (!width || !height) return publishHitbox(null);
  if (!testCircle) {
    // Raster once onto the physical backing store, including fractional DPI.
    const w=Math.round(width*window.devicePixelRatio), h=Math.round(height*window.devicePixelRatio);
    if (canvas.width!==w) canvas.width=w;
    if (canvas.height!==h) canvas.height=h;
    occupancy.invalidate();
    paintSprite(true,true);
    return;
  }
  sizeCanvas(ctx, { width, height }, window.devicePixelRatio);
  const circle = {
    x: width / 2,
    y: height / 2,
    radius: Math.min(width, height) * 0.27,
  };
  drawCircle(ctx, circle, { shadow: false });
  painted = true;
  publishHitbox({ ...circle, width, height });
}

// A DPI change can affect physical pixels without changing the CSS size.
const observer = new ResizeObserver(() => {
  if (active) { paint(); refreshBasics(); }
});

function setStatus({ diagnostics: flags={}, preset: next="balanced", visible, paused, playground, testCircle: circleMode, roaming, inspecting: showMap }: OverlayStatus) {
  const accepts = !flags.noCursor && !flags.passThrough;
  const changed = accepts!==interactive || !!flags.noScan!==!!diagnostics.noScan;
  interactive=accepts;
  diagnostics=flags;
  if (!interactive) mask=pointer=undefined;
  walker?.configure(flags);
  if (diagnostics.noScan) desktopFeed.current=undefined;
  visible = visible && !playground;
  inspecting = !!showMap;
  preset=next;
  timings=inspecting && visible && !paused ? new Timings() : undefined;
  if (walker) walker.timings=timings;
  if (!changed && visible && !paused && active && testCircle === circleMode && !!walker === !!(roaming && !circleMode)) {
    hintKey="";
    return;
  }
  stopFrames?.();
  stopFrames=undefined;
  occupancy.invalidate();
  // Retain the current route and personality across Pause and Hide.
  if (!roaming || circleMode) walker = undefined;
  if (testCircle !== circleMode) {
    painted = false;
    observer.disconnect();
  }
  testCircle = circleMode;
  canvas.className = testCircle ? "" : "sprite";
  active = visible && !paused;
  if (!active || !walker || flags.noScan) {
    if (hintKey && native && !flags.noScan) void invoke("terrain_interest",{point:null,idle:!walker}).catch(()=>{});
    hintKey="";
  }
  closeButton.hidden = !native || !active || !testCircle || !interactive;
  if (active) {
    previous = performance.now();
    if (native && !testCircle && roaming) {
      if (!walker) {
        walker=new NativeRoaming();
        walker.configure(flags);
      }
      nextBasics=0;
      refreshBasics();
      walker.timings=timings;
      walker.resume(previous);
    }
    if (changed) observer.disconnect();
    observer.observe(canvas, { box: "device-pixel-content-box" });
    if (!testCircle) stopFrames=scheduleFrames(rate, time=>{
      const current=walker;
      if (!current) {
        if (!pendingMask) paintSprite();
        return;
      }
      if (diagnostics.noScan && (!current.drive || current.needsResync)) refreshBasics();
      // The adapter admits a single native move. While it is busy only
      // simulate. Commit the newest pose and its mask together next frame.
      void current.step(time,()=>paintSprite(false)).then(moved=>{
        if (!active || walker!==current) return;
        if (moved===false) {
          if (current.needsResync) occupancy.invalidate();
          return;
        }
        if (moved===undefined && !pendingMask) paintSprite();
      });
    });
  } else {
    observer.disconnect();
    // A reload while paused may have no frame to freeze yet.
    if (visible && !painted) paint();
  }
}

if (native) {
  const overlay = getCurrentWindow();
  const renderer = new Channel<OverlayStatus>(setStatus);
  const desktop = new Channel(desktopFeed.receive);
  void invoke("watch_overlay", { renderer, desktop })
    .catch(error => console.error("Cannot subscribe to OctoDesk controls", error));
  window.addEventListener("pagehide", () => {
    setStatus({ visible: false, paused: false, testCircle });
    publishHitbox(null);
  });
  window.addEventListener("error", () => publishHitbox(null));
  canvas.addEventListener("pointerdown", event => {
    if (!active || !interactive || diagnostics.noMove || !event.isPrimary || event.button !== 0) return;
    // A pointer can cross a transparent gap between native cursor polls.
    if (!testCircle) {
      const col = Math.floor(event.offsetX * GRID / canvas.clientWidth);
      const row = Math.floor(event.offsetY * GRID / canvas.clientHeight);
      if (col < 0 || col >= GRID || row < 0 || row >= GRID || !mask?.[row * GRID + col]) return;
    }
    event.preventDefault();
    walker?.manual();
    pet.behavior.startle();
    void overlay.startDragging().catch(error => console.error("Cannot move OctoDesk", error));
  });

  closeButton.addEventListener("mousedown", event => event.preventDefault());
  closeButton.addEventListener("click", () => {
    void overlay.close().catch(error => console.error("Cannot close OctoDesk", error));
  });
  document.addEventListener("contextmenu", event => event.preventDefault());
} else {
  setStatus({ visible: true, paused: false, testCircle: false });
}

canvas.addEventListener("pointermove", event => {
  if (!active || !interactive) return;
  pointer = { x: event.offsetX * GRID / canvas.clientWidth, y: event.offsetY * GRID / canvas.clientHeight };
});
canvas.addEventListener("pointerleave", () => { pointer = undefined; });
