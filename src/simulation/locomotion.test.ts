import { describe, expect, it, vi } from "vitest";
import { nativeTracks } from "../desktopGeometry";
import { OVERLAY_GRID, pixels } from "../view/octopus";
import { crossings, openStop, screenOf } from "./exploration";
import type { Point } from "./geometry";
import { boundaries, distance, Navigation } from "./navigation";
import { Roamer } from "./roaming";
import { tuning } from "./tuning";

const area = {x:-950,y:-1100,width:2200,height:2200};
const r = 18;
const start = {x: 0,y:0};
const step = 1/60;

function trip(target: Point, radius = r) {
  const ai = new Roamer(new Navigation(area,radius,[]), start, 63);
  ai.place(start, .001);
  ai.path = [{...openStop(target),via:"free"}];
  return ai;
}

describe("muscle-driven crawling", () => {
  it("requires planted, contracting tips to start the body moving", () => {
    const ai = trip({x:600,y:0});
    const disabled = vi.spyOn(ai.pet, "traction", "get").mockReturnValue({x:0,y:0});
    let pulled = false;
    for (let i=0; i<70; i++) {
      ai.advance(step);
      pulled ||= ai.pet.pose.arms.some(a=>a.stroke.force.x>0);
    }
    expect(pulled).toBe(true);
    expect(ai.position).toEqual(start);
    disabled.mockRestore();
    for (let i=0; i<60; i++) ai.advance(step);
    expect(ai.position.x).toBeGreaterThan(r);
    expect(ai.pet.pose.body.x).toBe(ai.position.x);
  });

  it("staggers all eight arms, bounds the links and keeps planted tips still through a pull", () => {
    const ai = trip({x:800,y:-500});
    const arms = ai.pet.pose.arms;
    const lengths = arms.map(a=>distance(a.joints[0],a.joints[1]));
    const traces = arms.map(()=>new Set<string>());
    const anchors = new Map<number,Point>();
    let maxError=0, maxRatio=0, mixed=0, anchoredMotion=0, compression=0, stretch=0;
    for (let tick=0; tick<600; tick++) {
      const last = {...ai.position};
      ai.advance(step);
      const pose = ai.pet.pose;
      compression = Math.max(compression,pose.compression);
      stretch = Math.min(stretch,pose.compression);
      if (new Set(arms.map(a=>a.stroke.state)).size>=4) mixed++;
      arms.forEach(({joints,stroke},i)=>{
        traces[i].add(stroke.state);
        for (let j=1;j<joints.length;j++) {
          maxRatio=Math.max(maxRatio,distance(joints[j],joints[j-1])/lengths[i]);
        }
        if (!stroke.anchor) {
          anchors.delete(i);
          if (stroke.force.x || stroke.force.y) throw new Error("Unplanted arm produced tension");
          return;
        }
        if (!anchors.has(i)) anchors.set(i,{...stroke.anchor});
        maxError = Math.max(maxError,distance(anchors.get(i)!,joints[15]));
        if (stroke.state==="pulling" && distance(ai.position,last)>.01) anchoredMotion++;
      });
    }
    for (const trace of traces) {
      for (const state of ["relaxed","searching","reaching","extending","gripping","pulling","releasing","recovering"]) {
        expect(trace.has(state),state).toBe(true);
      }
    }
    expect(traces.some(t=>t.has("curling"))).toBe(true);
    expect(mixed).toBeGreaterThan(300);
    expect(anchoredMotion).toBeGreaterThan(250);
    expect(maxError).toBeLessThan(1e-6);
    expect(maxRatio).toBeLessThanOrEqual(tuning.maxStretch+1e-7);
    expect(compression).toBeGreaterThan(.2);
    expect(stretch).toBeLessThan(-.2);
  });

  it.each([[1,0],[0,-1],[-1,0],[0,1],[-.6,-.8]])("traverses empty space toward (%s, %s)", (x,y)=>{
    const ai=trip({x:800*x,y:800*y});
    let acceleration=0;
    for(let i=0;i<300;i++) {
      const v={...ai.velocity};
      ai.advance(step);
      acceleration=Math.max(acceleration,distance(v,ai.velocity)/step);
    }
    expect(acceleration).toBeLessThanOrEqual(r*tuning.maxAcceleration+.001);
    expect(ai.position.x*x+ai.position.y*y).toBeGreaterThan(10*r);
    expect(Math.abs(ai.position.x*y-ai.position.y*x)).toBeLessThan(3*r);
  });

  it("matches arm states, joints, motion and memory at 15 through 144 Hz",()=>{
    function run(hz:number) {
      const ai = trip({x:-650,y:-650});
      for (let i=0;i<hz*5;i++) ai.advance(1/hz);
      return [ai.position,ai.velocity,ai.pet.pose,ai.exploration.cells];
    }
    const reference = run(60);
    for (const hz of [15,30,144]) expect(run(hz)).toEqual(reference);
  });

  it("unloads only stale grips when an accessible line scrolls away",()=>{
    const makeGraph=(y:number)=>new Navigation(area,r,nativeTracks({
      windows:[],taskbars:[],terrain:null,overlay:null,
      ui:[{line:true,bounds:{x:-50,y,width:1100,height:15}}],
    },area,r));
    const ai=trip({x:800,y:0});
    ai.updateGraph(makeGraph(1));
    const arms=ai.pet.pose.arms;
    for(let tick=0;tick<300;tick++){
      ai.advance(step);
      const pulling = arms.find(a=>a.stroke.contact && a.stroke.force.x>0);
      const virtual = arms.find(a=>!a.stroke.contact && a.stroke.anchor);
      if (!pulling || !virtual) continue;
      const anchor = virtual.stroke.anchor;
      const before = {...ai.position};
      ai.updateGraph(makeGraph(80));
      expect(ai.position).toEqual(before);
      expect(pulling.stroke.anchor).toBeUndefined();
      expect(pulling.stroke.force).toEqual({x:0,y:0});
      expect(pulling.stroke.state).toBe("releasing");
      expect(virtual.stroke.anchor).toBe(anchor);
      for(let i=0;i<90;i++) ai.advance(step);
      expect(ai.position.x).toBeGreaterThan(before.x+r);
      return;
    }
    throw new Error("No simultaneous real and virtual grips");
  });
});

it("leaves the taskbar for an interior destination even on an empty desktop",()=>{
  const screen={x:0,y:0,width:1280,height:800};
  for (const seed of [1,10,110,12345]) {
    const ai=new Roamer(new Navigation(screen,r,boundaries(screen,"taskbar"),true),
      {x:640,y:800-1.86*r},seed);
    ai.startAtDock();
    let furthest=0;
    for(let i=0;i<200;i++){
      ai.advance(.1);
      furthest=Math.max(furthest,800-ai.position.y);
    }
    expect(furthest).toBeGreaterThan(160);
    expect(ai.exploration.counts.free).toBeGreaterThan(0);
  }
});

it("crosses offset displays via visible seams, retaining the route at a DPI change",()=>{
  const displays=[
    {x:-580,y:-180,width:580,height:530},
    {x:0,y:100,width:530,height:550},
    {x:160,y:650,width:650,height:540},
  ];
  const from={x:-400,y:-110}, to={x:660,y:960};
  const steps=crossings(displays,from,to,r)!;
  expect(steps).toHaveLength(2);
  expect(crossings([displays[0],displays[2]],from,to,r)).toBeUndefined();
  const graph=(radius:number)=>new Navigation({x:-580,y:-180,width:1390,height:1370},radius,[],true,displays);
  const ai=new Roamer(graph(r),from,20);
  ai.path=[...steps,{...openStop(to),via:"free"}];
  const visited=new Set<number>();
  for(let i=0;i<3000 && ai.path.length;i++){
    ai.advance(step);
    const screen=screenOf(ai.position,displays);
    if(screen===1 && !visited.has(1)){
      ai.resize(graph(r*1.25),{...ai.position});
      expect(ai.destination?.x).toBe(to.x);
    }
    visited.add(screen);
  }
  expect([...visited]).toEqual([0,1,2]);
  expect(distance(ai.position,to)).toBeLessThan(.01);
});

it("fits every animated pixel including tip outlines inside native padding",()=>{
  for (const scale of [1,1.25,1.5,2]) {
    const ai=trip({x:0,y:-970},r*scale);
    ai.pet.setMaxStretch(1.5);
    for(let i=0;i<90;i++){
      ai.advance(1/30);
      const padded=pixels(ai.pet.pose,OVERLAY_GRID+12);
      const count=padded.filter(Boolean).length;
      for (const offset of [{x:0,y:0},{x:-2,y:-2},{x:2,y:2}]) {
        const actual=pixels(ai.pet.pose,OVERLAY_GRID,undefined,offset);
        if (count !== actual.filter(Boolean).length) {
          throw new Error("Cropped at display scale " + scale);
        }
      }
    }
  }
});
