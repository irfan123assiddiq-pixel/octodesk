import { invoke } from "@tauri-apps/api/core";
import { beforeEach, expect, it, vi } from "vitest";
import { nativeTracks, type DesktopGeometry } from "./desktopGeometry";
import { NativeRoaming } from "./nativeRoaming";
import { Navigation, boundaries, segment } from "./simulation/navigation";
import { Roamer } from "./simulation/roaming";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const overlay = { x: -840, y: -120, width: 200, height: 200 };
const desktop: DesktopGeometry = {
  workArea: { x: -1240, y: -160, width: 1240, height: 800 },
  windows: [], taskbars: [], terrain: null, overlay,
};

beforeEach(() => vi.mocked(invoke).mockReset().mockResolvedValue(true));

function falling() {
  const walker = new NativeRoaming();
  walker.receive(desktop, 0);
  walker.ai!.place(walker.ai!.position, 0);
  return walker;
}

it.each([
  ["bottom", -720, 508, "walk"],
  ["top", -720, -208, "hang"],
  ["left", -1298, 150, "climb"],
  ["right", -142, 150, "climb"],
] as const)("sets off along a %s taskbar at 125%% DPI", (taskbarSide, x, y, state) => {
  const walker = new NativeRoaming();
  walker.receive({ ...desktop, taskbarSide, overlay:{ ...overlay, x, y } }, 0);
  const ai = walker.ai!;
  const start = { ...ai.position };
  expect(ai.support?.track.kind).toBe("taskbar");
  for (let i=0; i<8; i++) ai.advance(.1);
  expect(ai.state).toBe(state);
  const flat = state !== "climb";
  expect(Math.abs(ai.position[flat ? "x" : "y"] - start[flat ? "x" : "y"])).toBeGreaterThan(5);
  expect(Math.abs(ai.position[flat ? "y" : "x"] - start[flat ? "y" : "x"])).toBeLessThan(1);
});

it("uses the native exposed spans, clips to this monitor and hangs under a high title bar", () => {
  const area = desktop.workArea!;
  const bounds = { x:-1300, y:-160, width:580, height:410 };
  const tracks = nativeTracks({...desktop, windows:[
    { bounds, zOrder: 0, edges: [
      { side:"top", title:true, line:-136, start:-1290, end:-1100 },
      { side:"top", title:true, line:-136, start:-900, end:-750 },
    ]},
    { bounds, zOrder: 1, edges: [] },
  ]}, area, 22.5);
  expect(tracks.filter(t=>t.kind==="window")).toEqual([]);
  expect(tracks.filter(t=>t.kind==="title").map(t=>[t.side,t.start.x,t.end.x]))
    .toEqual([["bottom",-1240,-1100], ["bottom",-900,-750]]);
});

it("reaches an isolated window from the taskbar via a real fall, then recovers if it disappears", () => {
  const area = { x:0, y:0, width:1600, height:950 };
  const r = 18;
  const top = segment("window", "floating", "top", { x:580, y:400 }, { x:1020, y:400 });
  const outer = boundaries(area,"taskbar");
  const ai = new Roamer(new Navigation(area,r,[...outer,top],true), { x:800, y:917 }, 88, {free:0,ui:0,edge:1,cursor:0});
  ai.startAtDock();
  const states = new Set<string>();
  for (let i=0; i<1200 && ai.support?.track !== top; i++) {
    ai.advance(.1);
    states.add(ai.state);
  }
  expect(ai.support?.track).toBe(top);
  for (const state of ["walk","climb","hang","fall","land"]) expect(states.has(state), state).toBe(true);
  ai.updateGraph(new Navigation(area,r,outer,true));
  expect(ai.state).toBe("fall");
  for (let i=0; i<24; i++) ai.advance(.1);
  expect(ai.support?.track.windowId).toBe("floor");
});

it("moves in signed physical pixels at 125% DPI, awaiting each native acknowledgement", async () => {
  const walker = falling();
  expect(walker.ai!.graph.radius).toBe(22.5);
  expect(walker.ai!.position).toEqual({ x: -740, y: -30 });
  const move = walker.step(100);
  void walker.step(120);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(walker.box).toEqual(overlay);
  await move;
  expect(walker.box!.y).toBeGreaterThan(overlay.y);
  expect(invoke).toHaveBeenCalledWith("move_creature", {
    from: [overlay.x, overlay.y], to: [overlay.x, walker.box!.y],
  });
});

it("sends a moving sprite mask with the same native move, without painting a busy frame",async()=>{
  const walker=falling();
  const hitbox={x:40,y:40,width:80,height:80,radius:40,rows:Array(240).fill(0)};
  const paint=vi.fn(()=>hitbox);
  const pending=walker.step(100,paint);
  expect(await walker.step(117,paint)).toBe(false);
  expect(await pending).toBe(true);
  expect(paint).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledWith("move_creature",expect.objectContaining({hitbox}));
});

it("simulates during IPC stalls and publishes only the latest physical position",async()=>{
  let acknowledge!:(ok:boolean)=>void;
  vi.mocked(invoke).mockReturnValueOnce(new Promise<boolean>(resolve=>{acknowledge=resolve;}));
  const walker=falling();
  const first=walker.step(50);
  const sent=walker.ai!.position.y;
  for (const time of [67,84,101]) await walker.step(time);
  expect(walker.ai!.position.y).toBeGreaterThan(sent);
  const capped=walker.ai!.position.y;
  await walker.step(250);
  expect(walker.ai!.position.y).toBe(capped);
  expect(invoke).toHaveBeenCalledTimes(1);
  acknowledge(true);
  await first;
  await walker.step(267);
  expect(invoke).toHaveBeenCalledTimes(2);
  const last=vi.mocked(invoke).mock.calls[1][1];
  expect(last).toMatchObject({to:[overlay.x,Math.round(walker.ai!.position.y-overlay.height*36/80)]});
});

it("retains navigation links for unchanged objects and ignores one-pixel detector noise",()=>{
  const walker=new NativeRoaming();
  const snapshot=(y:number,n:number)=>({...desktop,uiSample:n,ui:[
    {runtime:"stable",bounds:{x:-805,y,width:110,height:26},role:"button"}]});
  walker.receive(snapshot(-50,1),100);
  const graph=walker.ai!.graph;
  walker.receive(snapshot(-50,2),200);
  walker.receive(snapshot(-49,3),300);
  expect(walker.ai!.graph).toBe(graph);
  walker.receive(snapshot(-48,4),400);
  expect(walker.ai!.graph).not.toBe(graph);
});

it("holds still on stale geometry or a held button and waits after a manual drag", async () => {
  const walker = falling();
  await walker.step(600);
  walker.receive({ ...desktop, primaryDown: true }, 640);
  await walker.step(700);
  expect(invoke).not.toHaveBeenCalled();
  const now = performance.now();
  walker.manual();
  walker.receive({ ...desktop, overlay: { ...overlay, x: -600 } }, now + 900);
  await walker.step(now + 950);
  expect(walker.ai!.position.x).toBe(-500);
  expect(invoke).not.toHaveBeenCalled();
  walker.receive({ ...desktop, workArea: null }, now + 3000);
  expect(walker.drive).toBeUndefined();
});

it("keeps an attached thumb moving through a drag owned by another app at 125% DPI",async()=>{
  const walker=new NativeRoaming();
  const snapshot=(n:number)=>({...desktop,overlay:{...walker.box??overlay},primaryDown:n>0,
    automation:true,uiSample:n+1,ui:[{role:"thumb",runtime:"stable",
      bounds:{x:-757,y:12-4*n,width:34,height:14}}]});
  walker.receive(snapshot(0),0);
  const ai=walker.ai!;
  const thumb=ai.graph.tracks.find(t=>t.object?.role==="thumb" && t.side==="top")!;
  expect(ai.perch(thumb,5)).toBe(true);
  for(let n=1;n<=12;n++) {
    const before={...ai.position};
    walker.receive(snapshot(n),100*n);
    expect(ai.position).toEqual(before);
    await walker.step(100*n);
  }
  expect(ai.physics.holds[0].grip.windowId).toBe(thumb.windowId);
  expect(walker.box!.y).toBeLessThan(overlay.y-36);
  expect(walker.box!.y).toBeGreaterThan(overlay.y-48);
  expect(invoke).toHaveBeenCalled();
});

it.each(["rejection", "error"])("resynchronizes from the scanner after a native %s", async mode => {
  const walker = falling();
  if (mode === "error") vi.mocked(invoke).mockRejectedValueOnce(new Error("unavailable"));
  else vi.mocked(invoke).mockResolvedValueOnce(false);
  await walker.step(100);
  await walker.step(150);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(walker.box).toEqual(overlay);
  walker.receive({ ...desktop, overlay: { ...overlay, y: 90 } }, 170);
  expect(walker.ai!.position).toEqual({ x: -740, y: 180 });
  expect(walker.ai!.path).toEqual([]);
});

it("ignores a rejected old move after the overlay crosses a DPI boundary", async () => {
  const walker = falling();
  vi.mocked(invoke).mockResolvedValueOnce(false);
  const pending = walker.step(100);
  const resized = {...desktop,overlay:{x:-860,y:-138,width:240,height:240}};
  walker.receive(resized,110);
  await pending;
  expect(walker.ai!.position).toEqual({x:-740,y:-30});
  expect(walker.ai!.graph.radius).toBe(27);
  expect(walker.box).toEqual(resized.overlay);
  walker.ai!.place(walker.ai!.position,0);
  await walker.step(210);
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("projects signed UIA line and scrollbar geometry and retires it on stale input", async () => {
  const walker = new NativeRoaming();
  const scan = {...desktop,automation:true,ui:[
    {line:true,bounds:{x:-810,y:-80,width:120,height:30}},
    {line:false,bounds:{x:-660,y:-90,width:12,height:150}},
  ]};
  walker.receive(scan,0);
  const tracks = walker.ai!.graph.tracks;
  expect(tracks.filter(t=>t.kind==="scrollbar").map(t=>t.side)).toEqual(["left","right"]);
  expect(tracks.find(t=>t.kind==="text")?.start).toEqual({x:-810,y:-50});
  expect(walker.surfaces.find(t=>t.windowId.startsWith("uia/"))?.start).toEqual({x:12,y:28});
  await walker.step(501);
  expect(walker.surfaces.some(t=>t.windowId.startsWith("uia/"))).toBe(false);
  walker.receive(scan,550);
  expect(walker.surfaces.some(t=>t.windowId.startsWith("uia/"))).toBe(true);
});

it("coalesces small distant moves using the same animated logical origin as the mask",async()=>{
  const walker=falling();
  const ai=walker.ai!;
  vi.spyOn(ai,"advance").mockImplementation(()=>{ai.position.x+=2;return true;});
  await walker.step(100);
  expect(await walker.step(117)).toBeUndefined();
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(walker.offset).toEqual({x:1,y:0});
  await walker.step(134);
  expect(walker.offset).toEqual({x:0,y:0});
  expect(invoke).toHaveBeenLastCalledWith("move_creature",{
    from:[overlay.x+2,overlay.y],to:[overlay.x+6,overlay.y],
  });
  walker.receive({...desktop, overlay:walker.box!,cursor:{...ai.position}},135);
  await walker.step(151);
  expect(invoke).toHaveBeenCalledTimes(3);
});

it("keeps simulating in the fixed overlay and rebases before resuming movement",async()=>{
  const walker=falling();
  const start=walker.ai!.position.y;
  walker.configure({noMove:true});
  for(const t of [50,100,150]) await walker.step(t);
  expect(walker.ai!.position.y).toBeGreaterThan(start);
  expect(walker.box).toEqual(overlay);
  walker.configure({});
  await walker.step(180);
  expect(invoke).not.toHaveBeenCalled();
  walker.receive(desktop,200);
  expect(walker.ai!.position.y).toBe(start);
  expect(walker.needsResync).toBe(false);
});

it("ignores old cursor state when tracking stops and keeps roaming without scanner ticks",async()=>{
  const walker=falling();
  walker.configure({noCursor:true});
  walker.receive({...desktop,primaryDown:true,cursor:{x:0,y:0}},1);
  await walker.step(100);
  expect(invoke).toHaveBeenCalledTimes(1);
  walker.configure({noScan:true});
  walker.receive(desktop,101);
  walker.ai!.place(walker.ai!.position,0);
  await walker.step(760);
  expect(invoke).toHaveBeenCalledTimes(2);
  walker.configure({});
  expect(walker.needsResync).toBe(true);
});
