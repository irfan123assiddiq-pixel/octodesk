import { describe, expect, it } from "vitest";
import { nativeTracks, projectTracks, terrainStatus, type DesktopGeometry, type VisualFoothold } from "../desktopGeometry";
import { NativeRoaming } from "../nativeRoaming";
import { findGrip, gripPoint } from "./grip";
import { Navigation } from "./navigation";
import { Octopus } from "./octopus";
import { Roamer } from "./roaming";

const area = {x:-320, y:0, width:640, height:480};
const box = {x:-48,y:160,width:96,height:96};
const r = 18;
const line = (y:number, x=-96, width=192) => ({x,y,width});
const rows = [404,382,360,338].map(y=>line(y));

function snapshot(footholds: VisualFoothold[]): DesktopGeometry {
  return {workArea:area, overlay:box, windows:[], taskbars:[], taskbarSide:"bottom",
    smartTerrain:true, terrain:{rgb:[0,0,0],footholds}};
}

function graph(...spans: VisualFoothold[]) {
  return new Navigation(area,r,nativeTracks(snapshot(spans),area,r),true);
}

describe("Smart Terrain navigation", () => {
  it("distinguishes a disabled detector, capture failure and an empty valid patch", () => {
    expect(terrainStatus({...snapshot([]),smartTerrain:false,terrain:null})).toContain("off");
    expect(terrainStatus({...snapshot([]),terrain:null})).toContain("unavailable");
    expect(terrainStatus(snapshot([]))).toContain("0 stable edges");
    expect(terrainStatus(snapshot(rows))).toContain("4 stable edges");
  });

  it("wanders from the dock onto stacked lines, climbs, crawls and hangs without input", () => {
    const ai = new Roamer(graph(...rows), {x:0,y:447},1,{free:0,ui:1,edge:0,cursor:0});
    ai.startAtDock();
    const visits = new Set<number>();
    const states = new Set<string>();
    for (let i=0; i<500; i++) {
      ai.advance(.1);
      if (ai.support?.track.kind === "foothold") {
        visits.add(ai.support.track.start.y);
        states.add(ai.state);
      }
    }
    expect(visits.size).toBeGreaterThanOrEqual(3);
    for (const state of ["reach","crawl","climb","hang"]) expect(states.has(state),state).toBe(true);
  });

  it("keeps an overlapping support but cancels walking across a newly unstable gap", () => {
    const nav = graph(line(244));
    const track = nav.tracks.find(t=>t.kind==="foothold" && t.side==="top")!;
    const ai = new Roamer(nav,{x:-42,y:244-1.86*r},10);
    ai.support = {...ai.position,track};
    ai.path = [{...ai.support,x:48,via:"along"}];
    ai.updateGraph(graph(line(244,-64,168)));
    expect(ai.destination?.x).toBe(48);
    expect(ai.support?.track.start.x).toBe(-64);
    ai.updateGraph(graph(line(244,-64,54),line(244,15,89)));
    expect(ai.support?.x).toBe(-42);
    expect(ai.path).toEqual([]);
    ai.updateGraph(graph());
    expect(ai.state).toBe("fall");
    for (let i=0;i<10;i++) ai.advance(.1);
    expect(ai.support?.track.kind).toBe("taskbar");
  });

  it("chooses a rail face from the approaching side and keeps a tip fixed when the crop moves", () => {
    const nav = graph({x:18,y:110,width:0,height:194},line(228));
    const tip = {x:18,y:190};
    expect(findGrip(nav.tracks,tip,2,{x:11,y:190})?.side).toBe("left");
    expect(findGrip(nav.tracks,tip,2,{x:25,y:190})?.side).toBe("right");
    const grip = findGrip(projectTracks(nav.tracks,box,48),{x:21,y:34},1,{x:21,y:25})!;
    expect(grip.side).toBe("top");
    const next = projectTracks(graph(line(228,-64,160)).tracks,{...box,x:-32},48);
    expect(gripPoint(next,grip)).toEqual({x:13,y:34});
  });

  it("lets each tentacle release only the contact that disappeared", () => {
    const body = {x:0,y:200,radius:r};
    const pet = new Octopus(body);
    const [left,right] = pet.pose.arms;
    const ledge = (tip:{x:number;y:number})=>line(Math.round(tip.y),Math.round(tip.x)-16,32);
    const a = ledge(left.joints[left.joints.length-1]);
    const b = ledge(right.joints[right.joints.length-1]);
    pet.advance(1/60,body,undefined,graph(a,b).tracks);
    expect(left.grip).toBeDefined();
    expect(right.grip).toBeDefined();
    pet.advance(1/60,body,undefined,graph(b).tracks);
    expect(left.grip).toBeUndefined();
    expect(right.grip).toBeDefined();
  });

  it("expires temporary tracks on stale input and can reacquire the same geometry", async () => {
    const walker = new NativeRoaming();
    walker.receive(snapshot(rows),100);
    const hasVisual = () => walker.ai!.graph.tracks.some(t=>t.kind==="foothold");
    expect(hasVisual()).toBe(true);
    await walker.step(700);
    expect(hasVisual()).toBe(false);
    walker.receive(snapshot(rows),720);
    expect(hasVisual()).toBe(true);
    walker.receive({...snapshot(rows), terrain:null, smartTerrain:false},800);
    expect(hasVisual()).toBe(false);
  });
});
