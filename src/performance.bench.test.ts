import { expect, it } from "vitest";
import { SpriteMask } from "./mask";
import { DesktopWorld } from "./simulation/world";
import { Navigation } from "./simulation/navigation";
import { Roamer } from "./simulation/roaming";
import { OVERLAY_GRID, pixels } from "./view/octopus";
import type { DesktopGeometry } from "./desktopGeometry";

const area = {x:0,y:0,width:1920,height:1080};
const body = {x:720,y:520};
const modes = ["basic","uia","smart","both","scroll"] as const;

// Synthetic CPU timings only. Never call a capture API or access real windows.
it.each(modes)("profiles %s tracking and motion with synthetic geometry", mode=>{
  const world = new DesktopWorld();
  const input: DesktopGeometry = {
    overlay:null,workArea:area,taskbars:[],
    windows:[{id:"a",bounds:{x:30,y:50,width:1300,height:870},zOrder:0}],
    ui:mode==="basic" || mode==="smart" ? [] : Array.from({length:32},(_,i)=>({
      bounds:{x:240,y:110+i*22,width:420+i*3,height:19},runtime:"test",line:true})),
    terrain:mode==="basic" || mode==="uia" ? null : {rgb:[1,2,3],
      footholds:Array.from({length:12},(_,i)=>({x:641,y:399+20*i,width:184}))},
  };
  let graph = new Navigation(area,18,world.scan(input,area,18,0),true);
  const ai = new Roamer(graph,body,72);
  ai.place(body,.1);
  let worldMs=0, graphMs=0, physicsMs=0, rasterMs=0, maskMs=0, routeMs=0;
  let opaque=0;
  const output=new Uint8Array(OVERLAY_GRID**2);
  const mask=new SpriteMask();
  const frames=600;
  for (let i=0;i<frames;i++) {
    if (i%4===0) {
      input.uiSample=i;
      if (mode==="scroll") {
        input.windows[0].bounds={...input.windows[0].bounds,x:30+i%80};
        for (const box of input.ui!) box.bounds={...box.bounds,y:box.bounds.y-1};
      }
      const t=performance.now();
      const tracks=world.scan(input,area,18,i*1000/60);
      const t1=performance.now();
      graph = new Navigation(area,18,tracks,true);
      ai.updateGraph(graph,world.removed);
      worldMs+=t1-t;
      graphMs+=performance.now()-t1;
    }
    if (i%120===0) {
      const t=performance.now();
      graph.routes(graph.nodes[Math.floor(graph.nodes.length/2)],18*32);
      routeMs+=performance.now()-t;
    }
    const t=performance.now();
    ai.advance(1/60);
    const t1=performance.now();
    const grid=pixels(ai.pet.pose, OVERLAY_GRID,output);
    const t2=performance.now();
    const hit=mask.update(grid,OVERLAY_GRID,i*1000/60);
    if(hit) opaque+=hit.rows.filter(Boolean).length;
    physicsMs+=t1-t;
    rasterMs+=t2-t1;
    maskMs+=performance.now()-t2;
  }
  expect(opaque).toBeGreaterThan(frames);
  const us=(ms:number,n=frames)=>Math.round(1000*ms/n);
  console.log(mode,"mean us",JSON.stringify({world:us(worldMs,150),graph:us(graphMs,150),
    route:us(routeMs,5),physics:us(physicsMs),raster:us(rasterMs),mask:us(maskMs)}));
},15000);
