import { clamp, type Point, type Rect } from "./geometry";
import { distance, segment, type Navigation, type Stop, type Waypoint } from "./navigation";
import { tuning, type Destination } from "./tuning";
import type { Personality } from "./utility";

export function openStop({x,y}: Point): Stop {
  const point = {x,y};
  return {x,y,track:segment("free","open","top",point,point)};
}
const freeStep = (p:Point): Waypoint => ({...openStop(p),via:"free"});
const within = (p:Point,b:Rect) => p.x>=b.x && p.y>=b.y && p.x<b.x+b.width && p.y<b.y+b.height;
export const screenOf = (p:Point, screens:Rect[]) => screens.findIndex(b=>within(p,b));

function inset(p: Point, screen: Rect) {
  return Math.min(p.x-screen.x, screen.x+screen.width-p.x, p.y-screen.y, screen.y+screen.height-p.y);
}

function seam(a:Rect,b:Rect,margin:number) {
  const loX=Math.max(a.x,b.x), hiX=Math.min(a.x+a.width,b.x+b.width);
  const loY=Math.max(a.y,b.y), hiY=Math.min(a.y+a.height,b.y+b.height);
  if (loX>hiX || loY>hiY || Math.max(hiX-loX,hiY-loY)<2*margin) return;
  return {x:(loX+hiX)/2,y:(loY+hiY)/2};
}

// A straight line through the bounding rectangle of an L-shaped desktop
// could disappear in a gap. Route via shared monitor edges instead.
export function crossings(screens:Rect[],from:Point,to:Point,margin:number):Waypoint[] | undefined {
  const start=screenOf(from,screens), goal=screenOf(to,screens);
  if (goal<0) return;
  if (start===goal || start<0) return [];
  const queue=[{index:start, steps:[] as Waypoint[]}];
  const seen=new Set([start]);
  for (const entry of queue) {
    for (let i=0;i<screens.length;i++) {
      if (seen.has(i)) continue;
      const p=seam(screens[entry.index],screens[i],margin);
      if (!p) continue;
      const steps=[...entry.steps,freeStep(p)];
      if (i===goal) return steps;
      queue.push({index:i,steps});
      seen.add(i);
    }
  }
}

export interface Visit extends Rect { heat:number }
export interface Goal { category:Destination; stop:Stop; steps:Waypoint[] }

export class Exploration {
  readonly cells: Visit[] = [];
  readonly counts = {free:0,ui:0,edge:0,cursor:0};
  readonly recent: Point[] = [];
  category?: Destination;
  private cursorWait=0;
  private elapsed=0;
  private layout="";
  private edgeSeconds=0;
  private edgeRun=0;

  constructor(readonly weights = tuning.weights) {}

  tick(dt:number, position:Point, screens:Rect[]) {
    this.cursorWait-=dt;
    this.elapsed+=dt;
    const display = screens[screenOf(position,screens)];
    if (display && inset(position, display) < Math.min(display.width,display.height)*.115) {
      this.edgeSeconds += dt;
    } else this.edgeSeconds = 0;
    if (this.elapsed<.25 && this.cells.length) return;
    const key=screens.map(s=>[s.x,s.y,s.width,s.height].join()).join("/");
    if (key!==this.layout) {
      this.layout=key;
      this.cells.length=0;
      for (const s of screens) {
        const width=s.width/5, height=s.height/4;
        for (let i=0;i<20;i++) this.cells.push({width,height,
          x:s.x+i%5*width,y:s.y+Math.floor(i/5)*height,heat:0});
      }
    }
    const decay=Math.exp(-this.elapsed/tuning.memorySeconds);
    for (const cell of this.cells) {
      cell.heat*=decay;
      if (within(position,cell)) cell.heat=Math.min(1,cell.heat+this.elapsed*.28);
    }
    this.elapsed=0;
  }

  select(graph:Navigation, from:Point, mind:Personality, cursor?:Point, pursuit=false): Goal | undefined {
    const {displays:screens,radius:r}=graph;
    const pools: Record<Destination, Stop[]> = {free:[],ui:[],edge:[],cursor:[]};
    for (const n of graph.nodes) {
      const k=n.track.kind;
      if (n.track.object?.visible===false) continue;
      if (k==="boundary" && graph.seekWindows) continue;
      const edge=k==="boundary"||k==="window"||k==="taskbar"||k==="title";
      if (distance(n,from) < (edge ? 2.6 : .53)*r || !crossings(screens,from,n,r)) continue;
      pools[edge?"edge":"ui"].push(n);
    }
    const onScreen=cursor && screens.find(s=>within(cursor,s));
    if (cursor && onScreen && (pursuit || this.cursorWait<=0) &&
        distance(from,cursor)>3*r && distance(from,cursor)<32*r && crossings(screens,from,cursor,r)) {
      const d=distance(cursor,from);
      pools.cursor.push(openStop({
        x:clamp(cursor.x+(from.x-cursor.x)*r*2.7/d,onScreen.x+2*r,onScreen.x+onScreen.width-2*r),
        y:clamp(cursor.y+(from.y-cursor.y)*r*2.7/d,onScreen.y+2*r,onScreen.y+onScreen.height-2*r),
      }));
    }
    for (const b of screens) {
      if (!crossings(screens,from,b,r)) continue;
      const margin=Math.min(2.4*r,b.width*.22,b.height*.22);
      for (let i=0;i<20;i++) {
        const p={x:b.x+margin+mind.random()*(b.width-margin*2),
          y:b.y+margin+mind.random()*(b.height-margin*2)};
        if (distance(p,from)>Math.min(4*r,b.width*.2)) pools.free.push(openStop(p));
      }
    }
    // Escape a long perimeter visit even if the only exposed geometry
    // is the dock. Respect an explicitly surface-only configuration.
    const escape = this.weights.free > 0 && (this.edgeSeconds > 3 || this.edgeRun >= 2 ||
      (!pools.ui.length && this.edgeSeconds > .35));
    if (escape) {
      const interior = pools.free.filter(p => {
        const screen = screens[screenOf(p,screens)];
        return inset(p,screen) > Math.min(screen.width,screen.height)*.23;
      });
      if (interior.length) pools.free = interior;
    }
    const available=(Object.keys(pools) as Destination[]).filter(k=>pools[k].length && this.weights[k]>0);
    let draw=mind.random()*available.reduce((sum,k)=>sum+this.weights[k],0);
    const category = pursuit && pools.cursor.length ? "cursor" : escape && pools.free.length ? "free" :
      available.find(k=>(draw-=this.weights[k])<0) ?? "free";
    const candidates=pools[category];
    const prev=this.recent[0];
    let best:Stop|undefined, highest=-Infinity;
    for (const candidate of candidates) {
      const d=distance(candidate,from)/r;
      const heat=this.cells.find(cell=>within(candidate,cell))?.heat ?? 0;
      const close=this.recent.findIndex(p=>distance(p,candidate)<r*5);
      const novelty=1.2+mind.needs.curiosity*1.4;
      const wanted=category==="free" ? 12+mind.needs.energy*10 : category==="ui" ? 4 : 10;
      const transfer=screenOf(from,screens)!==screenOf(candidate,screens);
      const sameSurface=mind.visited(candidate.track.windowId);
      const reverse = this.recent[1] && distance(candidate,this.recent[1]) < r*5;
      const score=mind.random()*.92 - heat*novelty - (close<0 ? 0 : 3/(1+.3*close))
        + (candidate.track.object?.attention??0)*mind.needs.curiosity*1.8
        - Math.abs(d-wanted)*(transfer ? .008 : .041)
        - (prev && distance(prev,candidate)<r*2 ? 2 : 0)
        - (transfer ? .75 : 0) - (category==="edge" && sameSurface ? 1.2 : 0)
        - (reverse ? 1.8 : 0);
      if(score>highest){highest=score; best=candidate;}
    }
    if(!best) return;
    const steps=crossings(screens,from,best,r);
    if(!steps) return;
    if(!pursuit) {
      this.counts[category]++;
      this.edgeRun = category==="edge" ? this.edgeRun+1 : 0;
      this.category=category;
      this.recent.unshift({x:best.x,y:best.y});
      if (this.recent.length>10) this.recent.pop();
      if(category==="cursor") this.cursorWait=tuning.cursorCooldown*(.8+.45*mind.random());
    }
    return {category,stop:best,steps};
  }
}
