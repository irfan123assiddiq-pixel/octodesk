import { activeWindow, MockDesktop } from "./simulation/desktop";
import { dragWindow, fitCircle, localPoint, type Point } from "./simulation/geometry";
import { drawOverlay, sizeCanvas } from "./view/canvas";
import { drawWallpaper } from "./view/wallpaper";
import { mountWindows, renderWindows } from "./view/windows";

const desktop = document.querySelector<HTMLElement>("#desktop")!;
const taskbar = document.querySelector<HTMLElement>("#taskbar")!;
const circle = document.querySelector<HTMLButtonElement>("#circle")!;
const edges = document.querySelector<HTMLInputElement>("#edges")!;
const wallpaper = document.querySelector<HTMLCanvasElement>("#wallpaper")!.getContext("2d")!;
const overlay = document.querySelector<HTMLCanvasElement>("#overlay")!.getContext("2d")!;

let model = new MockDesktop();
let area = { width: desktop.clientWidth, height: desktop.clientHeight };
let snapshot = model.snapshot(area, taskbar.offsetHeight);
let showHint = true;
let pendingFrame: number | undefined;
let drag: { pointerId: number; start: Point; update: (delta: Point) => void } | undefined;

function render() {
  snapshot = model.snapshot(area, taskbar.offsetHeight);
  renderWindows(snapshot);
  drawOverlay(overlay, snapshot, edges.checked, showHint);
}

function resize() {
  if (!desktop.clientWidth || !desktop.clientHeight) return;
  endDrag();
  area = { width: desktop.clientWidth, height: desktop.clientHeight };
  sizeCanvas(wallpaper, area, window.devicePixelRatio);
  sizeCanvas(overlay, area, window.devicePixelRatio);
  drawWallpaper(wallpaper, area);
  render();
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
  drag = undefined;
  desktop.classList.remove("dragging");
}

desktop.addEventListener("pointermove", event => {
  if (drag?.pointerId !== event.pointerId) return;
  const point = pointer(event);
  showHint = false;
  drag.update({ x: point.x - drag.start.x, y: point.y - drag.start.y });
  if (pendingFrame === undefined) {
    pendingFrame = requestAnimationFrame(() => {
      pendingFrame = undefined;
      render();
    });
  }
});
desktop.addEventListener("lostpointercapture", event => {
  if (drag?.pointerId === event.pointerId) endDrag();
});
window.addEventListener("blur", endDrag);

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
      model.placeWindow(id, dragWindow(win.bounds, delta, handle, area), area);
    });
  },
});

circle.addEventListener("pointerdown", event => {
  const { x, y, radius } = snapshot.circle;
  startDrag(event, delta => {
    model.placeCircle(fitCircle({ x: x + delta.x, y: y + delta.y }, radius, area), area);
  });
});

circle.addEventListener("keydown", event => {
  const { x, y, radius } = snapshot.circle;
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
  showHint = false;
  model.placeCircle(fitCircle(center, radius, area), area);
  render();
});

edges.addEventListener("change", render);
document.querySelector("#reset")!.addEventListener("click", () => {
  endDrag();
  model = new MockDesktop();
  showHint = true;
  render();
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
