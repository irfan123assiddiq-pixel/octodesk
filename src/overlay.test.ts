import type { Channel } from "@tauri-apps/api/core";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { afterEach, expect, it, vi } from "vitest";
import type { OverlayStatus } from "./overlay";
import { drawCircle } from "./view/canvas";

vi.mock("./view/canvas", async importOriginal => ({
  ...await importOriginal<typeof import("./view/canvas")>(),
  drawCircle: vi.fn(),
}));

vi.mock("./view/octopus", async importOriginal => ({
  ...await importOriginal<typeof import("./view/octopus")>(),
  drawOctopus: () => {
    const mask = new Uint8Array(80 * 80);
    mask[36 * 80 + 40] = 1;
    return mask;
  },
}));

afterEach(() => {
  clearMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.resetModules();
});

async function mountOverlay(dpi: number, initial = { visible: true, paused: false }) {
  const invoke = vi.fn();
  vi.stubGlobal("window", Object.assign(new EventTarget(), {
    devicePixelRatio: dpi, crypto: globalThis.crypto, setInterval: vi.fn(), clearInterval: vi.fn(),
  }));
  vi.stubGlobal("isTauri", true);
  mockWindows("overlay");
  mockIPC(invoke);

  const canvas = Object.assign(new EventTarget(), {
    width: 0, height: 0, clientWidth: 80, clientHeight: 80,
    getBoundingClientRect: () => ({ width: 80, height: 80 }),
    getContext: () => ({ canvas, setTransform: vi.fn() }),
  });
  const close = Object.assign(new EventTarget(), { hidden: true });
  vi.stubGlobal("document", Object.assign(new EventTarget(), {
    querySelector: (selector: string) => selector === "canvas" ? canvas : close,
  }));
  let resize!: () => void;
  const disconnect = vi.fn();
  vi.stubGlobal("ResizeObserver", class {
    constructor(draw: () => void) { resize = draw; }
    observe() { resize(); }
    disconnect = disconnect;
  });
  await import("./overlay");
  expect(invoke).toHaveBeenCalledWith("watch_overlay", { renderer: expect.anything(), desktop: expect.anything() });
  const renderer: Channel<OverlayStatus> = invoke.mock.calls[0][1].renderer;
  const setStatus = (status: typeof initial) => renderer.onmessage({ ...status, testCircle: true });
  setStatus(initial);
  return { canvas, close, invoke, resize, disconnect, setStatus, renderer };
}

it("keeps Desktop Mode free of hover controls and drags only from painted sprite pixels", async () => {
  const { canvas, close, invoke, renderer } = await mountOverlay(1.25);
  const status = { visible:true, paused:false, testCircle:false, roaming:true };
  renderer.onmessage(status);
  expect(close.hidden).toBe(true);
  const press = (offsetX:number) => canvas.dispatchEvent(Object.assign(new Event("pointerdown"), {
    button:0, isPrimary:true, offsetX, offsetY:36,
  }));
  invoke.mockClear();
  press(38);
  expect(invoke).not.toHaveBeenCalled();
  press(40);
  expect(invoke).toHaveBeenCalledWith("plugin:window|start_dragging", { label: "overlay" });
  renderer.onmessage({...status, playground:true});
  invoke.mockClear();
  press(40);
  expect(invoke).not.toHaveBeenCalled();
});

it.each([1, 1.25, 2])("keeps the circle centered at %sx display scaling", async dpi => {
  const { canvas, invoke } = await mountOverlay(dpi);
  expect(canvas).toMatchObject({ width: 80 * dpi, height: 80 * dpi });
  expect(drawCircle).toHaveBeenCalledWith(
    expect.anything(), { x: 40, y: 40, radius: 21.6 }, { shadow: false },
  );
  expect(invoke).toHaveBeenCalledWith("set_overlay_hitbox", {
    hitbox: { x: 40, y: 40, radius: 21.6, width: 80, height: 80 },
  });
});

it("clears the native hitbox when leaving the overlay page", async () => {
  const { invoke } = await mountOverlay(1);
  window.dispatchEvent(new Event("pagehide"));
  expect(invoke).toHaveBeenLastCalledWith("set_overlay_hitbox", { hitbox: null });
});

it("waits for Show after a hidden reload and paints one frozen frame if paused", async () => {
  const { setStatus, resize, close, invoke } = await mountOverlay(1, { visible: false, paused: true });
  resize();
  expect(drawCircle).not.toHaveBeenCalled();
  expect(invoke).toHaveBeenCalledTimes(1);
  setStatus({ visible: true, paused: true });
  resize();
  expect(drawCircle).toHaveBeenCalledTimes(1);
  expect(close.hidden).toBe(true);
});

it("stops drawing and dragging on emergency hide until both Show and Resume", async () => {
  const { canvas, close, invoke, setStatus, resize, disconnect } = await mountOverlay(1);
  setStatus({ visible: false, paused: true });
  expect(disconnect).toHaveBeenCalled();
  invoke.mockClear();
  resize();
  setStatus({ visible: true, paused: true });
  resize();
  canvas.dispatchEvent(Object.assign(new Event("pointerdown"), { button: 0, isPrimary: true }));
  expect(close.hidden).toBe(true);
  expect(invoke).not.toHaveBeenCalled();
  expect(drawCircle).toHaveBeenCalledTimes(1);

  setStatus({ visible: true, paused: false });
  expect(close.hidden).toBe(false);
  expect(drawCircle).toHaveBeenCalledTimes(2);
  expect(invoke).toHaveBeenCalledWith("set_overlay_hitbox", expect.anything());
});

it("starts a native drag only on a primary press and closes without requesting focus", async () => {
  const { canvas, close, invoke } = await mountOverlay(1);
  invoke.mockClear();
  const press = (button: number, isPrimary: boolean) =>
    canvas.dispatchEvent(Object.assign(new Event("pointerdown"), { button, isPrimary }));
  press(2, true);
  press(0, false);
  expect(invoke).not.toHaveBeenCalled();
  press(0, true);
  expect(close.hidden).toBe(false);
  close.dispatchEvent(new Event("click"));
  expect(invoke.mock.calls).toEqual([
    ["plugin:window|start_dragging", { label: "overlay" }],
    ["plugin:window|close", { label: "overlay" }],
  ]);
});

it.each([{passThrough:true},{noCursor:true},{noMove:true}])("blocks native dragging with %o and restores it on exit",async diagnostics=>{
  const {canvas,invoke,renderer}=await mountOverlay(1);
  const status={visible:true,paused:false,testCircle:false,roaming:true};
  const press=()=>canvas.dispatchEvent(Object.assign(new Event("pointerdown"),{
    button:0,isPrimary:true,offsetX:40,offsetY:36,
  }));
  invoke.mockClear();
  renderer.onmessage({...status,diagnostics});
  press();
  expect(invoke).not.toHaveBeenCalledWith("plugin:window|start_dragging",expect.anything());
  if (!("noMove" in diagnostics)) expect(invoke).not.toHaveBeenCalledWith("set_overlay_hitbox",expect.anything());
  renderer.onmessage(status);
  press();
  expect(invoke).toHaveBeenCalledWith("plugin:window|start_dragging",{label:"overlay"});
});
