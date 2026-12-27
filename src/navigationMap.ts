import { listen } from "@tauri-apps/api/event";
import { drawDebug, updateStats, type DebugScene } from "./view/roamingDebug";
import { sizeCanvas } from "./view/canvas";

const canvas = document.querySelector("canvas")!;
const ctx = canvas.getContext("2d")!;
const panel = document.querySelector("pre")!;
let scene: DebugScene | undefined;
let expires: number;
const nearby=document.querySelector<HTMLInputElement>("#nearby")!;
const labels=document.querySelector<HTMLInputElement>("#labels")!;
nearby.addEventListener("change",draw);
labels.addEventListener("change",draw);

function draw() {
  const { clientWidth: width, clientHeight: height } = canvas;
  ctx.clearRect(0, 0, width, height);
  if (scene) {
    drawDebug(ctx, scene, width, height, true,nearby.checked,labels.checked);
    updateStats(panel, scene);
  } else {
    panel.textContent = "Roaming inactive";
  }
}

new ResizeObserver(() => {
  const { clientWidth: width, clientHeight: height } = canvas;
  if (!width || !height) return;
  sizeCanvas(ctx, { width, height }, window.devicePixelRatio);
  draw();
}).observe(canvas);

void listen<DebugScene>("navigation-frame", event => {
  scene = event.payload;
  draw();
  window.clearTimeout(expires);
  expires = window.setTimeout(() => {
    scene = undefined;
    draw();
  }, 1500);
});
