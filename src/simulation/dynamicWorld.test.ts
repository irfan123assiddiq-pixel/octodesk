import { expect, it } from "vitest";
import type { DesktopGeometry, DetectedBox } from "../desktopGeometry";
import { debugScene } from "../view/roamingDebug";
import { boundaries, distance, Navigation, segment, type Track } from "./navigation";
import { Roamer } from "./roaming";
import { DesktopWorld } from "./world";

const screen={x:-1000,y:-120,width:1000,height:940};
const r=18;
const pos={x:-530,y:300-1.86*r};
const rect={x:-800,y:20,width:540,height:600};
const line=(y=300,runtime="editor"):DetectedBox=>({
  bounds:{x:-640,y:y-18,width:220,height:18},line:true,role:"line",parent:"app",runtime,
});
function scene(ui:DetectedBox[]=[line()],x=rect.x):DesktopGeometry {
  return {windows:[{id:"app",bounds:{...rect,x},zOrder:2}],taskbars:[],overlay:null,terrain:null,
    workArea:screen,ui,automation:true};
}
const tick=(ai:Roamer,n:number)=>{for(let i=0;i<n;i++) ai.advance(1/60);};
const uiTrack=(tracks:Track[])=>tracks.find(t=>t.kind==="text" && t.side==="top")!;

function rider() {
  const world=new DesktopWorld();
  const graph=(frame:DesktopGeometry,time:number)=>new Navigation(screen,r,world.scan(frame,screen,r,time),true);
  const ai=new Roamer(graph(scene(),0),pos,42);
  const target=uiTrack(ai.graph.tracks);
  expect(ai.perch(target,6)).toBe(true);
  tick(ai,12);
  function scan(frame:DesktopGeometry,time:number) {
    ai.updateGraph(graph(frame,time),world.removed);
  }
  return {ai,world,scan,id:target.windowId};
}

it("translates planted tips with a slowly scrolling range and pulls the body with lag",()=>{
  const {ai,scan,id}=rider();
  const grip=ai.physics.holds[0], anchor={...grip.anchor};
  for(let i=1;i<=15;i++){
    const before={...ai.position};
    scan(scene([line(300-i*3)]),i*100);
    expect(ai.position).toEqual(before);
    expect(grip.grip.windowId).toBe(id);
    expect(grip.anchor.y).toBe(anchor.y-i*3);
    tick(ai,6);
    expect(distance(ai.pet.pose.arms[grip.arm].joints[15],grip.anchor)).toBeLessThan(1e-6);
  }
  expect(ai.position.y).toBeLessThan(pos.y-35);
  expect(ai.position.y).toBeGreaterThan(pos.y-45);
  expect(ai.physicalState).toBe("swinging");
  expect(grip.age).toBeGreaterThan(1);
  expect(grip.tension).toBeGreaterThan(0);
});

it("follows window translation between provider batches, including on negative monitors",()=>{
  const {ai,scan}=rider();
  const old=ai.physics.holds[0].local;
  for(let i=1;i<=5;i++) {
    scan(scene([],rect.x+3*i),i*70);
    tick(ai,4);
  }
  expect(ai.physics.holds[0].local).toEqual(old);
  expect(ai.position.x).toBeGreaterThan(pos.x+6);
  expect(ai.position.x).toBeLessThan(pos.x+16);
});

it("preserves a temporary miss with decaying confidence, then expires a deleted line",()=>{
  const {ai,scan,id}=rider();
  scan(scene([]),200);
  expect(ai.physics.holds[0].confidence).toBeLessThan(1);
  scan(scene(),330);
  expect(ai.physics.holds[0].confidence).toBe(1);
  expect(ai.physics.holds[0].grip.windowId).toBe(id);
  scan(scene([]),900);
  expect(ai.state).toBe("fall");
  expect(ai.physics.lastRelease).toContain("expired");
});

it.each(["minimized","closed","covered","replaced","fast scroll","page scroll","offscreen"])(
  "drops support promptly on %s and preserves momentum without background holds", event=>{
    const {ai,scan}=rider();
    const s=scene();
    if(event==="minimized" || event==="closed") s.windows=[];
    if(event==="covered") s.windows.unshift({bounds:{...rect},id:"front",zOrder:0});
    if(event==="replaced") s.ui=[line(300,"another")];
    if(event==="fast scroll") s.ui=[line(262)];
    if(event==="page scroll") s.ui=[line(140)];
    if(event==="offscreen") s.windows[0].bounds.x=-1900;
    ai.velocity.x=47;
    scan(s,100);
    expect(ai.state).toBe("fall");
    expect(ai.velocity.x).toBe(47);
    expect(ai.physics.holds).toHaveLength(0);
    tick(ai,6);
    expect(ai.position.x).toBeGreaterThan(pos.x);
    expect(ai.velocity.y).toBeGreaterThan(50);
    expect(ai.path).toHaveLength(0);
    expect(ai.pet.pose.arms.every(a=>!a.stroke.anchor && !a.grip)).toBe(true);
  });

it("moves with a window title for a long drag and releases when the held span is covered",()=>{
  const world=new DesktopWorld();
  const graph=(dx:number,cut=false)=>{
    const s=scene([],rect.x+dx);
    s.windows[0].edges=[{side:"top",line:300,start:rect.x+dx,end:rect.x+dx+(cut?120:rect.width),title:true}];
    return new Navigation(screen,r,world.scan(s,screen,r,dx*25),true);
  };
  const ai=new Roamer(graph(0),pos,42);
  const title=ai.graph.tracks.find(t=>t.kind==="title")!;
  expect(ai.perch(title,1)).toBe(true);
  for(let dx=4;dx<=100;dx+=4) {
    ai.updateGraph(graph(dx),world.removed);
    tick(ai,6);
  }
  expect(ai.position.x).toBeGreaterThan(pos.x+90);
  expect(ai.position.x).toBeLessThan(pos.x+100);
  const vx=ai.velocity.x;
  ai.updateGraph(graph(104,true),world.removed);
  expect(ai.state).toBe("fall");
  expect(ai.velocity.x).toBe(vx);
});

it("keeps a planted point stationary when a visual scan trims an edge, then drops it when disabled",()=>{
  const world=new DesktopWorld();
  const graph=(x:number,enabled=true)=>{
    const s=scene([]);
    if(enabled) s.terrain={rgb:[0,0,0],footholds:[{x,y:300,width:210}]};
    return new Navigation(screen,r,world.scan(s,screen,r,x+630),true);
  };
  const ai=new Roamer(graph(-630),pos,42);
  expect(ai.perch(ai.graph.tracks.find(t=>t.kind==="foothold")!,5)).toBe(true);
  const start=ai.physics.holds.map(h=>h.anchor);
  ai.updateGraph(graph(-594),world.removed);
  expect(ai.physics.holds.map(h=>h.anchor)).toEqual(start);
  ai.updateGraph(graph(-588,false),world.removed);
  expect(ai.state).toBe("fall");
});

it("keeps an inverted hold during a slow horizontal ride after manual placement",()=>{
  const world=new DesktopWorld();
  const graph=(n:number)=>{
    const s=scene([{role:"button",runtime:"button",parent:"app",
      bounds:{x:pos.x-40+3*n,y:240,width:80,height:25}}]);
    return new Navigation(screen,r,world.scan(s,screen,r,n*100),true);
  };
  const start={x:pos.x,y:265+1.86*r};
  const ai=new Roamer(graph(0),start,42);
  ai.place(start,.5);
  tick(ai,64);
  expect(ai.physicalState).toBe("hanging");
  expect(ai.physics.holds.length).toBeGreaterThan(0);
  for(let i=1;i<=14;i++){
    ai.updateGraph(graph(i),world.removed);
    tick(ai,6);
  }
  expect(ai.physics.holds[0].normal.y).toBe(1);
  expect(ai.position.x).toBeGreaterThan(start.x+30);
});

it("rides a vertical thumb when UI Automation updates every other window scan",()=>{
  const world=new DesktopWorld();
  const graph=(n:number)=>{
    const s=scene([{role:"thumb",runtime:"scroll",parent:"app",
      bounds:{x:-500,y:240+Math.floor(n/2)*4,width:15,height:56}}]);
    s.uiSample=10+Math.floor(n/2);
    return new Navigation(screen,r,world.scan(s,screen,r,n*67),true);
  };
  const start={x:-500-1.86*r,y:267};
  const ai=new Roamer(graph(0),start,42);
  ai.place(start,.4);
  tick(ai,55);
  expect(ai.physicalState).toBe("climbing");
  const id=ai.physics.holds[0].grip.windowId;
  for(let n=1;n<=24;n++){
    ai.updateGraph(graph(n),world.removed);
    tick(ai,4);
  }
  expect(ai.physics.holds[0].grip.windowId).toBe(id);
  expect(ai.physics.holds[0].anchor.x).toBe(-500);
  expect(ai.position.y).toBeGreaterThan(start.y+40);
  expect(ai.position.y).toBeLessThan(start.y+48);
});

it("does not keep a deleted object alive by replaying a cached provider batch",()=>{
  const {ai,scan}=rider();
  const s={...scene(),uiSample:2};
  scan(s,100);
  scan(s,420);
  expect(ai.physics.holds.length).toBeGreaterThan(0);
  scan(s,610);
  expect(ai.state).toBe("fall");
  expect(ai.physics.lastRelease).toContain("expired");
});

it("clips a translated window to real displays and loses tips in a monitor gap",()=>{
  const world=new DesktopWorld();
  const monitors=[{...screen,width:480},{x:-420,y:-120,width:420,height:940}];
  const graph=(n:number)=>{
    const s=scene([],rect.x+n*4);
    s.monitors=monitors;
    s.windows[0].edges=[{side:"top",line:300,start:rect.x+n*4,end:-260+n*4,title:false}];
    return new Navigation(screen,r,world.scan(s,screen,r,n*80),true,monitors);
  };
  const ai=new Roamer(graph(0),{...pos,x:-560},42);
  const pieces=ai.graph.tracks.filter(t=>t.kind==="window");
  expect(pieces.map(t=>[t.start.x,t.end.x])).toEqual([[-800,-520],[-420,-260]]);
  expect(ai.perch(pieces[0],5)).toBe(true);
  for(let n=1;n<=16;n++) {
    ai.updateGraph(graph(n),world.removed);
    if (ai.state==="fall") break;
    tick(ai,5);
    expect(Math.round(ai.position.x)).toBeLessThan(-520);
  }
  expect(ai.state).toBe("fall");
});

it("rejects an unrelated visual replacement and preserves a translating contour",()=>{
  const world=new DesktopWorld();
  function scan(x:number,shape:number,now:number) {
    const s=scene([]);
    s.terrain={rgb:[0,0,0],footholds:[],features:[{role:"icon",shape,
      bounds:{x,y:200,width:32,height:32},contour:[[x,200],[x+32,216],[x,232]]}]};
    world.scan(s,screen,r,now);
    return world.objects.filter(o=>o.source==="vision");
  }
  const [a]=scan(-500,23,0);
  const [b]=scan(-492,23,100);
  expect(b.id).toBe(a.id);
  expect(b.velocity.x).toBeCloseTo(80);
  const replacement=scan(-492,88,200);
  expect(replacement).toHaveLength(1);
  expect(replacement[0].id).not.toBe(a.id);
  expect(world.removed.get(a.id)).toBe("replaced");
});

it("uses common scroll displacement to distinguish adjacent document rows",()=>{
  const world=new DesktopWorld();
  const rows=(dy:number)=>[160,220,170,160].map((width,i)=>{
    const row=line(200+22*i+dy);
    row.bounds.width=width;
    return row;
  });
  world.scan(scene(rows(0)),screen,r,0);
  const ids=world.objects.filter(o=>o.role==="line").map(o=>o.id);
  world.scan(scene(rows(-20)),screen,r,200);
  expect(world.objects.filter(o=>o.role==="line").map(o=>o.id)).toEqual(ids);
});

it("redistributes load to the other object when a weaker arm slips",()=>{
  const ledge=(id:string,x:number)=>segment("text",id,"top",{x,y:300},{x:x+10,y:300});
  const a=ledge("weak",-553), b=ledge("strong",-518);
  const ai=new Roamer(new Navigation(screen,r,[a,b]),pos,20);
  ai.place(pos,5);
  ai.support={...pos,track:a};
  expect(ai.physics.attach(ai.pet,0,a,pos)).toBe(true);
  expect(ai.physics.attach(ai.pet,1,b,pos)).toBe(true);
  tick(ai,10);
  const [weak,strong]=ai.physics.holds;
  const partial=strong.tension;
  weak.limit=partial*1.05;
  ai.updateGraph(new Navigation(screen,r,[ledge("weak",-560),b]));
  tick(ai,1);
  expect(ai.physics.holds).toEqual([strong]);
  expect(strong.tension).toBeGreaterThan(partial);
  expect(ai.physics.lastRelease).toContain("tension");
  expect(ai.physicalState).toBe("slipping");
  ai.updateGraph(new Navigation(screen,r,[b]));
  expect(ai.support?.track.windowId).toBe("strong");
  expect(ai.state).not.toBe("fall");
  const debug=debugScene(ai,[]);
  expect(debug.holds[0].load).toBeGreaterThan(0);
  expect(debug.release).toContain("tension");
});

it("reaches sideways in free fall and catches a real rail with an elastic arrest",()=>{
  const {ai,scan}=rider();
  scan({...scene([]),windows:[]},100);
  const rail=segment("scrollbar","thumb","left",{x:pos.x+1.65*r,y:pos.y+1.8*r},{x:pos.x+1.65*r,y:pos.y+6*r});
  ai.updateGraph(new Navigation(screen,r,[rail,...boundaries(screen)]));
  const states=new Set<string>();
  let caughtAt=0,low=pos.y;
  for(let i=0;i<60;i++) {
    tick(ai,1);
    states.add(ai.physicalState);
    if (ai.physicalState==="catching" && !caughtAt) caughtAt=ai.position.y;
    low=Math.max(ai.position.y,low);
  }
  expect(states).toContain("airborne reaching");
  expect(states).toContain("catching");
  expect(ai.physics.holds[0]?.track.windowId).toBe("thumb");
  expect(low).toBeGreaterThan(caughtAt);
  expect(ai.position.y).toBeLessThan(low);
});

it("sweeps thin lines between ticks and leaves after impact and recovery",()=>{
  const {ai,scan}=rider();
  scan({...scene([]),windows:[]},100);
  const thin=segment("text","sentence","top",{x:pos.x-55,y:563},{x:pos.x+70,y:563});
  const nav=new Navigation(screen,r,[thin,...boundaries(screen)]);
  ai.updateGraph(nav);
  const states=new Set<string>();
  for(let i=0;i<600;i++) {
    tick(ai,1);
    states.add(ai.physicalState);
    if(ai.state==="land") expect(ai.position.y).toBeCloseTo(563-1.86*r);
  }
  expect(states).toContain("landing");
  expect(states).toContain("recovering");
  expect(ai.exploration.counts.free).toBeGreaterThan(0);
  expect(distance(pos,ai.position)).toBeGreaterThan(r);
});
