import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { activeWindow, MockDesktop } from "./simulation/desktop";
import { dragWindow, fitCircle, localPoint, type Point } from "./simulation/geometry";
import { Navigation, type Track } from "./simulation/navigation";
import { Roamer } from "./simulation/roaming";
import { mockTerrain } from "./view/mockTerrain";
import { anchors, debugScene, drawDebug, updateStats } from "./view/roamingDebug";
import { fitOctopus, Octopus } from "./simulation/octopus";
import { drawOverlay, sizeCanvas } from "./view/canvas";
import { drawOctopus, GRID, UNIT } from "./view/octopus";
import { motions } from "./simulation/motion";
import { drawWallpaper } from "./view/wallpaper";
import { mountWindows, positionHandle, renderWindows } from "./view/windows";

const desktop = document.querySelector<HTMLElement>("#desktop")!;
const taskbar = document.querySelector<HTMLElement>("#taskbar")!;
const circle = document.querySelector<HTMLButtonElement>("#circle")!;
const mode = document.querySelector<HTMLButtonElement>("#test-mode")!;
const motion = document.querySelector<HTMLSelectElement>("#motion")!;
const scale = document.querySelector<HTMLSelectElement>("#scale")!;
const roam = document.querySelector<HTMLInputElement>("#roam")!;
const debug = document.querySelector<HTMLInputElement>("#debug")!;
const stats = document.querySelector<HTMLElement>("#roaming-stats")!;
for (const name of motions) motion.add(new Option(name[0].toUpperCase() + name.slice(1), name));
const stretch = document.querySelector<HTMLSelectElement>("#stretch")!;
const creature = document.querySelector<HTMLCanvasElement>("#creature")!.getContext("2d")!;
const edges = document.querySelector<HTMLInputElement>("#edges")!;
const wallpaper = document.querySelector<HTMLCanvasElement>("#wallpaper")!.getContext("2d")!;
const overlay = document.querySelector<HTMLCanvasElement>("#overlay")!.getContext("2d")!;

let model = new MockDesktop();
let area = { width: desktop.clientWidth, height: desktop.clientHeight };
let snapshot = model.snapshot(area, taskbar.offsetHeight);
let surfaces: Track[] = [];
let ai: Roamer | undefined;
let manualUntil = 0;
let holdingPet = false;
let pet: Octopus | undefined;
let lookAt: Point | undefined;
let lastTime = 0;
let animation = 0;
let suspended = false;
let layerSize = 0;
let cells = GRID;
let paintedFrame = -1;
let testCircle = false;
let showHint = true;
let pendingFrame: number | undefined;
let drag: { pointerId: number; start: Point; update: (delta: Point) => void } | undefined;

function paintOverlay() {
  const borders = edges.checked ? surfaces.filter(s => s.kind === "window") : [];
  drawOverlay(overlay, snapshot, borders, showHint, testCircle);
  stats.hidden = !debug.checked || !pet || !ai;
  if (!stats.hidden && ai && pet) {
    const scene = debugScene(ai, anchors(pet.pose));
    drawDebug(overlay, scene, area.width, area.height);
    updateStats(stats, scene);
  }
}

function render() {
  snapshot = model.snapshot(area, taskbar.offsetHeight);
  if (testCircle) positionHandle(circle, snapshot.circle);
  else snapshot.circle = fitOctopus({ ...snapshot.circle, radius: UNIT * Number(scale.value) }, area);
  renderWindows(snapshot);
  surfaces = mockTerrain(desktop, snapshot);
  if (ai) ai.updateGraph(new Navigation({x: 0, y: 0, ...area}, snapshot.circle.radius, surfaces));
  paintOverlay();
}

function scheduleRender() {
  if (pendingFrame !== undefined) return;
  pendingFrame = requestAnimationFrame(() => {
    pendingFrame = undefined;
    render();
  });
}

function paintPet({ pose }: Octopus) {
  const { x, y } = pose.body;
  const left = Math.round(x - layerSize / 2);
  const top = Math.round(y - layerSize / 2 + 4 * Number(scale.value));
  creature.canvas.style.transform = `translate(${left}px, ${top}px)`;
  positionHandle(circle, pose.body);
  if (paintedFrame !== pose.animation.frame || (pet?.behavior.drive && pose.animation.motion !== "sleep")) {
    drawOctopus(creature, pose, cells);
    paintedFrame = pose.animation.frame;
  }
}

function animate(now: number) {
  if (!pet || document.hidden || suspended) return;
  const dt = (now - lastTime) / 1000;
  const automatic = ai && roam.checked && !motion.value && !holdingPet && now >= manualUntil;
  if (automatic && ai) {
    const stepped = ai.advance(dt, lookAt);
    if (!stepped) {
      lastTime = now;
      animation = requestAnimationFrame(animate);
      return;
    }
    Object.assign(snapshot.circle, ai.position);
    model.placeCircle(snapshot.circle, area);
    if (showHint && ai.state !== "observe") {
      showHint = false;
      paintOverlay();
    }
    const frame = paintedFrame;
    paintPet(pet);
    if (debug.checked && paintedFrame !== frame) paintOverlay();
  } else {
    if (pet.behavior.drive) pet.resetContacts();
    pet.behavior.drive = undefined;
    const frame = paintedFrame;
    if (pet.advance(dt, snapshot.circle, lookAt, surfaces)) paintPet(pet);
    if (debug.checked && paintedFrame !== frame) paintOverlay();
  }
  lastTime = now;
  animation = requestAnimationFrame(animate);
}

function scheduleAnimation() {
  cancelAnimationFrame(animation);
  if (pet && !document.hidden && !suspended) {
    lastTime = performance.now();
    animation = requestAnimationFrame(animate);
  }
}
document.addEventListener("visibilitychange", scheduleAnimation);

function configureReach() {
  if (!pet) return;
  pet.setMaxStretch(Number(stretch.value));
  // Include space for the tip outline beyond the longest fully extended arm.
  const zoom = Number(scale.value);
  cells = Math.max(GRID, 2 * Math.ceil(pet.reach / zoom + 6));
  layerSize = cells * zoom;
  creature.canvas.style.width = creature.canvas.style.height = layerSize + "px";
  creature.canvas.width = creature.canvas.height = layerSize;
  paintedFrame = -1;
  paintPet(pet);
}
stretch.addEventListener("change", configureReach);

function resetPet() {
  ai = undefined;
  manualUntil = 0;
  render();
  creature.canvas.hidden = stretch.disabled = testCircle;
  ai = testCircle ? undefined : new Roamer(new Navigation({x: 0, y: 0, ...area}, snapshot.circle.radius, surfaces), snapshot.circle);
  ai?.place(snapshot.circle, .45);
  pet = ai?.pet;
  if (pet) pet.behavior.preview = motions.find(name => name === motion.value);
  document.querySelector<HTMLButtonElement>("#preview")!.disabled = testCircle;
  configureReach();
  paintOverlay();
  scheduleAnimation();
}
motion.addEventListener("change", () => {
  if (pet) pet.behavior.preview = motions.find(name => name === motion.value);
  ai?.place(snapshot.circle, .65);
});
roam.addEventListener("change", () => ai?.place(snapshot.circle, .65));
debug.addEventListener("change", paintOverlay);
desktop.addEventListener("scroll", scheduleRender, true);
scale.addEventListener("change", resetPet);

function resize() {
  if (!desktop.clientWidth || !desktop.clientHeight) return;
  endDrag();
  area = { width: desktop.clientWidth, height: desktop.clientHeight };
  sizeCanvas(wallpaper, area, window.devicePixelRatio);
  sizeCanvas(overlay, area, window.devicePixelRatio);
  drawWallpaper(wallpaper, area);
  resetPet();
}

function pointer(event: PointerEvent): Point {
  return localPoint(event, desktop.getBoundingClientRect(), area);
}

function startDrag(event: PointerEvent, update: (delta: Point) => void) {
  if (!event.isPrimary || event.button !== 0 || drag) return;
  const target = event.currentTarget as HTMLElement;
  target.setPointerCapture(event.pointerId);
  const cursor = getComputedStyle(target).cursor;
  desktop.style.setProperty("--cursor", cursor === "grab" ? "grabbing" : cursor);
  desktop.classList.add("dragging");
  drag = { pointerId: event.pointerId, start: pointer(event), update };
}

function endDrag() {
  if (holdingPet) {
    holdingPet = false;
    manualUntil = performance.now() + 2200;
    ai?.place(snapshot.circle, .15);
  }
  drag = undefined;
  desktop.classList.remove("dragging");
}

desktop.addEventListener("pointermove", event => {
  if (!event.isPrimary) return;
  const point = pointer(event);
  lookAt = point;
  if (drag?.pointerId !== event.pointerId) return;
  drag.update({ x: point.x - drag.start.x, y: point.y - drag.start.y });
});
desktop.addEventListener("pointerleave", () => { lookAt = undefined; });
desktop.addEventListener("pointerup", event => {
  if (event.pointerType === "touch") lookAt = undefined;
});
desktop.addEventListener("lostpointercapture", event => {
  if (drag?.pointerId === event.pointerId) endDrag();
});
window.addEventListener("blur", () => {
  lookAt = undefined;
  endDrag();
});

mountWindows({
  raise(id) {
    model.raise(id);
    render();
  },
  minimize(id) {
    model.hide(id, "minimized");
    render();
  },
  close(id) {
    model.hide(id, "closed");
    render();
  },
  maximize(id) {
    showHint = false;
    model.toggleMaximize(id);
    render();
  },
  taskbar(id) {
    if (activeWindow(snapshot.windows) === id) model.hide(id, "minimized");
    else model.raise(id);
    render();
  },
  drag(event, id, handle) {
    const win = snapshot.windows.find(item => item.id === id)!;
    if (win.maximized) return;
    startDrag(event, delta => {
      showHint = false;
      model.placeWindow(id, dragWindow(win.bounds, delta, handle, area), area);
      scheduleRender();
    });
  },
});

function moveCreature(center: Point) {
  const target = fitCircle(center, snapshot.circle.radius, area);
  snapshot.circle = testCircle ? target : fitOctopus(target, area);
  model.placeCircle(snapshot.circle, area);
  manualUntil = performance.now() + 2200;
  ai?.place(snapshot.circle, .15);
  if (showHint || testCircle) {
    showHint = false;
    if (testCircle) scheduleRender();
    else paintOverlay();
  }
}

circle.addEventListener("pointerdown", event => {
  if (!event.isPrimary || event.button !== 0 || drag) return;
  holdingPet = true;
  pet?.behavior.startle();
  const { x, y } = pet?.pose.body ?? snapshot.circle;
  startDrag(event, delta => {
    moveCreature({ x: x + delta.x, y: y + delta.y });
  });
});

circle.addEventListener("keydown", event => {
  const { x, y } = snapshot.circle;
  const step = event.shiftKey ? 20 : 4;
  const center = { x, y };
  switch (event.key) {
    case "ArrowUp": center.y -= step; break;
    case "ArrowDown": center.y += step; break;
    case "ArrowLeft": center.x -= step; break;
    case "ArrowRight": center.x += step; break;
    default: return;
  }
  event.preventDefault();
  moveCreature(center);
});

edges.addEventListener("change", paintOverlay);
mode.addEventListener("click", () => {
  endDrag();
  testCircle = !testCircle;
  mode.setAttribute("aria-pressed", String(testCircle));
  mode.title = testCircle ? "Switch to Inky" : "Switch to test circle";
  const name = testCircle ? "Test circle" : "Inky the octopus";
  circle.setAttribute("aria-label", name + ". Drag or use arrow keys to move.");
  resetPet();
});
document.querySelector("#reset")!.addEventListener("click", () => {
  endDrag();
  model = new MockDesktop();
  showHint = true;
  resetPet();
});

const fullscreen = document.querySelector<HTMLButtonElement>("#fullscreen")!;
fullscreen.hidden = !document.fullscreenEnabled;
fullscreen.addEventListener("click", async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch {
    // A host can expose the fullscreen API but decline individual requests.
    fullscreen.title = "Fullscreen unavailable in this window";
    fullscreen.setAttribute("aria-label", fullscreen.title);
  }
});
document.addEventListener("fullscreenchange", () => {
  fullscreen.title = document.fullscreenElement ? "Exit fullscreen" : "Enter fullscreen";
  fullscreen.setAttribute("aria-label", fullscreen.title);
});

function watchDpi() {
  const resolution = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
  resolution.addEventListener("change", () => {
    resize();
    watchDpi();
  }, { once: true });
}
watchDpi();
new ResizeObserver(resize).observe(desktop);

// The standalone Vite playground never subscribes to native channels.
if (isTauri() && getCurrentWindow().label === "playground") {
  const renderer = new Channel<{ suspended: boolean; reset: boolean }>(status => {
    suspended = status.suspended;
    if (suspended) endDrag();
    circle.disabled = suspended;
    if (status.reset) document.querySelector<HTMLButtonElement>("#reset")!.click();
    scheduleAnimation();
  });
  void invoke("watch_playground", { renderer }).catch(error => console.error("Playground controls", error));
}
