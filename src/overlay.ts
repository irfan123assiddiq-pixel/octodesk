import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { emitTo } from "@tauri-apps/api/event";
import { anchors, debugScene } from "./view/roamingDebug";
import { desktopFeed, localSurfaces, terrainStatus } from "./desktopGeometry";
import { NativeRoaming } from "./nativeRoaming";
import { Octopus } from "./simulation/octopus";
import { drawOctopus, OVERLAY_GRID as GRID, UNIT } from "./view/octopus";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { Circle, Size } from "./simulation/geometry";
import { drawCircle, sizeCanvas } from "./view/canvas";

export interface OverlayStatus {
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
let painted = false;
let testCircle = false;
let mask: Uint8Array | undefined;
let timer: number | undefined;
let travel: number | undefined;
let walker: NativeRoaming | undefined;
let inspecting = false;
let lastReport = 0;
let lastHint = 0;
let hintKey = "";
desktopFeed.addEventListener("change", () => {
  if (!active || !desktopFeed.current || !walker) return;
  const now=performance.now();
  walker.receive(desktopFeed.current,now);
  if (now-lastHint<165) return;
  const ai=walker.drive;
  const hold=ai?.physics.holds[0];
  const target=hold?.track ?? ai?.path[0]?.track;
  const rect=target?.object?.bounds;
  const probe=hold?.anchor ?? ai?.path[0];
  const point=probe && rect && target?.object?.source!=="window" ?
    [Math.round(Math.max(rect.x,Math.min(rect.x+rect.width-1,probe.x))),
      Math.round(Math.max(rect.y,Math.min(rect.y+rect.height-1,
        target?.object?.line ? rect.y+rect.height/2 : probe.y)))] : null;
  const key=point?.join()??"";
  if (key===hintKey) return;
  hintKey=key;
  lastHint=now;
  void invoke("terrain_interest",{point}).catch(()=>{hintKey="";});
});
let previous = 0;
const center = { x: GRID / 2, y: GRID / 2 - 4, radius: UNIT };
const pet = new Octopus(center);
let pointer: { x: number; y: number } | undefined;

// Rust maps these CSS coordinates to the physical window, including on
// displays with fractional scaling. The native input worker owns hit testing.
function publishHitbox(hitbox: (Circle & Size & { rows?: number[] }) | null) {
  if (native) {
    void invoke("set_overlay_hitbox", { hitbox })
      .catch(error => console.error("Cannot update OctoDesk hitbox", error));
  }
}

function paintSprite(publish=true) {
  const now = performance.now();
  const drive = walker?.drive;
  if (!drive) {
    pet.advance((now - previous) / 1000, center, pointer ?? walker?.focus,
      walker?.ai ? walker.surfaces : localSurfaces(desktopFeed.current, GRID));
  }
  previous = now;
  const pose = (drive?.pet ?? pet).pose;
  const data = drawOctopus(ctx, pose, GRID);
  if (inspecting && drive && now - lastReport >= 125) {
    lastReport = now;
    const scene = debugScene(drive, anchors(pose), terrainStatus(desktopFeed.current),walker?.rates);
    void emitTo("navigation", "navigation-frame", scene)
      .catch(error => console.error("Cannot update navigation map", error));
  }
  mask = data;
  const stride = Math.ceil(GRID/32);
  const rows = Array<number>(GRID * stride).fill(0);
  for (let i = 0; i < data.length; i++) {
    if (!data[i]) continue;
    const column = i % GRID;
    rows[Math.floor(i / GRID)*stride + Math.floor(column/32)] += 2 ** (column%32);
  }
  const hitbox={ width: GRID, height: GRID, x: GRID/2, y: GRID/2, radius: GRID/2, rows };
  if (publish) publishHitbox(hitbox);
  painted = true;
  return hitbox;
}

function paint() {
  const { width, height } = canvas.getBoundingClientRect();
  if (!width || !height) return publishHitbox(null);
  if (!testCircle) {
    // Raster once onto the physical backing store, including fractional DPI.
    canvas.width = Math.round(width * window.devicePixelRatio);
    canvas.height = Math.round(height * window.devicePixelRatio);
    paintSprite();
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
  if (active) paint();
});

function setStatus({ visible, paused, playground, testCircle: circleMode, roaming, inspecting: showMap }: OverlayStatus) {
  visible = visible && !playground;
  inspecting = !!showMap;
  if (visible && !paused && active && testCircle === circleMode && !!walker === !!(roaming && !circleMode)) return;
  if (travel !== undefined) window.clearInterval(travel);
  travel = undefined;
  // Retain the current route and personality across Pause and Hide.
  if (!roaming || circleMode) walker = undefined;
  if (timer !== undefined) window.clearInterval(timer);
  timer = undefined;
  if (testCircle !== circleMode) {
    painted = false;
    observer.disconnect();
  }
  testCircle = circleMode;
  canvas.className = testCircle ? "" : "sprite";
  active = visible && !paused;
  if (!active || !walker) {
    if (hintKey && native) void invoke("terrain_interest",{point:null}).catch(()=>{});
    hintKey="";
  }
  closeButton.hidden = !native || !active || !testCircle;
  if (active) {
    previous = performance.now();
    if (native && !testCircle && roaming) {
      walker ??= new NativeRoaming();
      travel = window.setInterval(async () => {
        const current = walker;
        // Paint a moving frame once and send the matching mask with its
        // position. A stationary pose only needs a separate paint message.
        const moved=await current?.step(performance.now(),()=>paintSprite(false));
        if (moved!==undefined) return;
        if (!active || !current || current !== walker) return;
        if (performance.now() - previous >= current.stationaryDelay) paintSprite();
      }, 1000 / 60);
    }
    observer.observe(canvas, { box: "device-pixel-content-box" });
    if (!testCircle && !walker) timer = window.setInterval(paintSprite, 100);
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
    if (!active || !event.isPrimary || event.button !== 0) return;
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
  pointer = { x: event.offsetX * GRID / canvas.clientWidth, y: event.offsetY * GRID / canvas.clientHeight };
});
canvas.addEventListener("pointerleave", () => { pointer = undefined; });
