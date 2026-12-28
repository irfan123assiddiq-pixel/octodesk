import { nativeTracks, type DesktopFrame, type DesktopGeometry, type DetectedBox } from "../desktopGeometry";
import type { Point, Rect } from "./geometry";
import { distance, segment, type Track } from "./navigation";
import { tuning } from "./tuning";

type Source = "window" | "uia" | "vision";
export interface WorldObject extends DetectedBox {
  id: string;
  source: Source;
  role: string;
  previous: Rect;
  velocity: Point;
  acceleration: Point;
  confidence: number;
  visible: boolean;
  lastSeen: number;
  created: number;
  strength: number;
  friction: number;
  attention: number;
  attached: number[];
}

const center = (b: Rect) => ({x:b.x+b.width/2, y:b.y+b.height/2});
const inside = (p: Point,b: Rect) => p.x>=b.x && p.y>=b.y && p.x<b.x+b.width && p.y<b.y+b.height;
const translate = (b: Rect, v: Point) => ({...b,x:b.x+v.x,y:b.y+v.y});
const zero = {x:0,y:0};

function overlap(a: Rect,b: Rect) {
  const w = Math.max(0,Math.min(a.x+a.width,b.x+b.width)-Math.max(a.x,b.x));
  const h = Math.max(0,Math.min(a.y+a.height,b.y+b.height)-Math.max(a.y,b.y));
  return w*h / Math.max(1,a.width*a.height+b.width*b.height-w*h);
}

// A range provider often shares one runtime ID across a whole document.
// Use the displacement of distinctive line widths to disambiguate neighbours.
function scrollOffsets(boxes: DetectedBox[], old: WorldObject[]) {
  const votes = new Map<string, Map<number,number>>();
  for (const box of boxes) {
    if (!box.line || !box.runtime) continue;
    const matches = old.filter(o=>o.runtime===box.runtime && o.parent===box.parent &&
      o.role===box.role && o.bounds.width===box.bounds.width && o.bounds.height===box.bounds.height);
    if (matches.length!==1) continue;
    const dy = box.bounds.y - matches[0].bounds.y;
    const group = votes.get(box.runtime) ?? new Map<number,number>();
    group.set(dy,(group.get(dy)??0)+1);
    votes.set(box.runtime,group);
  }
  const shifts = new Map<string,number>();
  for (const [id,group] of votes) {
    const [dy,count] = [...group].sort((a,b)=>b[1]-a[1])[0];
    if (count>=2) shifts.set(id,dy);
  }
  return shifts;
}

function matchCost(o: WorldObject, box: DetectedBox, parent: Point, dy: number|undefined, dt: number) {
  if (o.runtime!==box.runtime || o.role!==box.role || o.parent!==box.parent ||
      o.shape!==box.shape) return Infinity;
  const a=o.bounds, b=box.bounds;
  // A crop can trim an otherwise stationary divider. Measure overlap
  // along it separately from motion perpendicular to it.
  if (o.role==="baseline" || o.role==="rail") {
    const flat=o.role==="baseline";
    const along=flat?"x":"y", across=flat?"y":"x", length=flat?"width":"height";
    const shared=Math.min(a[along]+a[length],b[along]+b[length])-Math.max(a[along],b[along]);
    const cross=Math.abs(b[across]-a[across]-parent[across]);
    return shared>Math.min(a[length],b[length])*.5 && cross<=12 ? cross+1-shared/Math.max(a[length],b[length]) : Infinity;
  }
  const identified=!!o.runtime && !box.line;
  const size=Math.abs(a.width-b.width)+Math.abs(a.height-b.height);
  if (!identified && size>Math.max(5,(a.width+a.height)*.14)) return Infinity;
  const expected=translate(a, {
    x:parent.x || o.velocity.x*dt,
    y:dy ?? (parent.y || o.velocity.y*dt),
  });
  const gap=distance(expected,b);
  if (!identified && gap > (dy!==undefined ? 5 : Math.max(42,Math.min(100,a.height*3)))) return Infinity;
  return gap + size*.6 + 15*(1-overlap(expected,b));
}

function update(source:Source, box:DetectedBox, id:string, old:WorldObject|undefined,
  now:number, dt:number, seen:boolean):WorldObject {
  const previous=old?.bounds ?? box.bounds;
  const velocity={x:(box.bounds.x-previous.x)/dt, y:(box.bounds.y-previous.y)/dt};
  const acceleration={x:(velocity.x-(old?.velocity.x??0))/dt,y:(velocity.y-(old?.velocity.y??0))/dt};
  const lastSeen=seen ? now : old?.lastSeen ?? now;
  const confidence = seen ? (source==="vision" && !old ? .72 : 1) :
    Math.max(0,1-.58*(now-lastSeen)/(1000*tuning.missingGrace));
  const role=box.role ?? source;
  const moving = Math.hypot(velocity.x,velocity.y)>4;
  return {...box,id,role,source,previous,velocity,acceleration,confidence,visible:seen,lastSeen,
    created:old?.created ?? now,attached:old?.attached ?? [],
    attention:Math.max((old?.attention??0)*Math.exp(-dt*1.7),moving ? 1 : !old ? role==="menu"?1.6:.8 : 0),
    strength:source==="window" ? 1.3 : source==="vision" ? .82 : box.line ? .94 : 1.1,
    friction:role==="thumb" ? .65 : source==="window" ? 1.2 : 1};
}

function edges(o:WorldObject):Track[] {
  const {x,y,width:w,height:h}=o.bounds;
  const text=o.line || o.role==="word";
  const rail=!text && (h>3*w || (["scrollbar","thumb","slider"].includes(o.role) && h>w));
  const kind=o.source==="vision"?"foothold":o.line?"text":rail?"scrollbar":"ui";
  const origin=o.role==="baseline"?{x:0,y}:o.role==="rail"?{x,y:0}:o.bounds;
  const face=(side:Track["side"],start:Point,end:Point):Track=>
    ({...segment(kind,o.id,side,start,end),origin,twoSided:true,object:o});
  if (rail) {
    const right=o.role==="rail"?x:x+w;
    return [face("left",{x,y},{x,y:y+h}),face("right",{x:right,y},{x:right,y:y+h})];
  }
  // Text has a selective baseline. A larger control has a distinct
  // top ledge to land on and an underside to hang from.
  const top=text ? y+h : y;
  return [face("top",{x,y:top},{x:x+w,y:top}),face("bottom",{x,y:y+h},{x:x+w,y:y+h})];
}

function onDisplays(track:Track, displays:Rect[]):Track[] {
  const flat=track.side==="top" || track.side==="bottom";
  const along=flat?"x":"y", cross=flat?"y":"x";
  const spans=displays.filter(m=>track.start[cross]>=m[cross] &&
    track.start[cross]<=m[cross]+(flat?m.height:m.width))
    .map(m=>[Math.max(m[along],track.start[along]),Math.min(m[along]+(flat?m.width:m.height),track.end[along])])
    .filter(([a,b])=>a<b).sort(([a],[b])=>a-b);
  const clipped:Track[]=[];
  for (const [a,b] of spans) {
    const last=clipped[clipped.length-1];
    if (last && a<=last.end[along]) last.end[along]=Math.max(b,last.end[along]);
    else clipped.push({...track,start:{...track.start,[along]:a},end:{...track.end,[along]:b}});
  }
  return clipped;
}

export class DesktopWorld {
  objects: WorldObject[]=[];
  readonly removed = new Map<string,string>();
  private serial=0;
  private last=0;
  private samples: Partial<Record<Source,number>>={};
  private times: Partial<Record<Source,number>>={};
  private frameKeys = new Map<string,string>();

  clear() {
    this.objects=[];
    this.samples={};
    this.times={};
    this.frameKeys.clear();
  }

  scan(desktop:DesktopGeometry, area:Rect, radius:number, now:number):Track[] {
    const dt=Math.max(1/120,(now-this.last)/1000);
    this.last=now;
    this.removed.clear();
    const previous=new Map(this.objects.map(o=>[o.id,o]));
    const current=new Map<string,WorldObject>();
    const original=[...desktop.windows,...desktop.taskbars].sort((a,b)=>a.zOrder-b.zOrder);
    const keys=new Map<string,string>();
    const windows=new Map<DesktopFrame,DesktopFrame>();
    for (const f of original) {
      const key=f.id ?? [f.bounds.x,f.bounds.y,f.bounds.width,f.bounds.height].join("/");
      const id=this.frameKeys.get(key) ?? "w"+(++this.serial);
      keys.set(key,id);
      windows.set(f,{...f,id});
      current.set(id,update("window",{bounds:f.bounds},id,previous.get(id),now,dt,true));
    }
    this.frameKeys=keys;
    const ordered=[...windows.values()];
    const frames=ordered.map(f=>current.get(f.id!)!);
    const monitors=desktop.monitors?.length ? desktop.monitors : [area];
    const blocked=(b:Rect,parent?:string|null)=>{
      const midpoint=center(b);
      if (!monitors.some(m=>inside(midpoint,m))) return true;
      for (const frame of frames) {
        if (frame.id===parent) return !inside(midpoint,frame.bounds);
        if (overlap(b,frame.bounds)>0) return true;
      }
      return !!parent;
    };
    const translateParent=(o:WorldObject)=>{
      const frame=o.parent && current.get(o.parent);
      return frame ? {x:frame.bounds.x-frame.previous.x,y:frame.bounds.y-frame.previous.y} : zero;
    };

    const reconcile=(source:Source, input:DetectedBox[], sequence:number|undefined, enabled:boolean)=>{
      const fresh=sequence===undefined || sequence!==this.samples[source];
      const elapsed=Math.max(dt,(now-(this.times[source]??now))/1000);
      if (fresh) this.times[source]=now;
      this.samples[source]=sequence;
      const old=this.objects.filter(o=>o.source===source);
      const boxes:DetectedBox[]=[];
      if (enabled && fresh) for (const raw of input.slice(0,64)) {
        const parent=raw.parent ? keys.get(raw.parent) : raw.parent===null ? undefined :
          ordered.find(f=>inside(center(raw.bounds),f.bounds))?.id;
        if ((raw.parent && !parent) || blocked(raw.bounds,parent)) continue;
        boxes.push({...raw,role:raw.role ?? (raw.line?"line":"control"),parent});
      }
      const shifts=scrollOffsets(boxes,old);
      const pairs:{cost:number;index:number;o:WorldObject}[]=[];
      const offsets=old.map(translateParent);
      boxes.forEach((box,index)=>{
        const shift=box.runtime ? shifts.get(box.runtime) : undefined;
        for (let i=0;i<old.length;i++) {
          const o=old[i];
          const cost=matchCost(o,box,offsets[i],shift,elapsed);
          if (Number.isFinite(cost)) pairs.push({cost,index,o});
        }
      });
      const matches=new Map<number,WorldObject>();
      const used=new Set<WorldObject>();
      for (const {index,o} of pairs.sort((a,b)=>a.cost-b.cost)) {
        if (!matches.has(index) && !used.has(o)) {matches.set(index,o);used.add(o);}
      }
      boxes.forEach((box,index)=>{
        const before=matches.get(index);
        // Ignore a single pixel of unheld detector noise. Compare with
        // the last accepted box, so slow scrolling still accumulates.
        if (before && !before.attached.length && before.role!=="thumb" &&
            before.bounds.width===box.bounds.width && before.bounds.height===box.bounds.height &&
            distance(before.bounds,box.bounds)<=1 && !shifts.get(box.runtime??"")) {
          const parent=translateParent(before);
          if (!parent.x && !parent.y) box.bounds=before.bounds;
        }
        const id=before?.id ?? source+"/"+(++this.serial);
        current.set(id,update(source,box,id,before,now,elapsed,true));
      });
      for (const o of old) {
        if (used.has(o)) continue;
        const delta=translateParent(o);
        const bounds=translate(o.bounds,delta);
        const replaced=boxes.some(b=>b.parent===o.parent && overlap(b.bounds,bounds)>.66 &&
          (b.runtime!==o.runtime || b.shape!==o.shape || b.role!==o.role ||
            (b.line && b.bounds.width!==o.bounds.width)));
        const scrolledOut=o.runtime && o.line && boxes.some(b=>b.runtime===o.runtime &&
          b.parent===o.parent && b.role===o.role && b.bounds.width===o.bounds.width &&
          b.bounds.height===o.bounds.height && distance(bounds,b.bounds)>radius*2.3) &&
          old.filter(b=>b.runtime===o.runtime && b.bounds.width===o.bounds.width).length===1;
        const reason=!enabled ? "source unavailable" : o.parent && !current.has(o.parent) ? "window gone" :
          blocked(bounds,o.parent) ? "occluded" : replaced ? "replaced" :
          scrolledOut ? "rapid scroll" :
          now-o.lastSeen>tuning.missingGrace*1000 ? "tracking expired" : "";
        if (reason) {this.removed.set(o.id,reason);continue;}
        if (current.size>=frames.length+112) continue;
        const contour=!delta.x && !delta.y ? o.contour : o.contour?.map(([x,y]):[number,number]=>[x+delta.x,y+delta.y]);
        const retained=update(source,{...o,bounds,contour},o.id,o,now,dt,false);
        if (!fresh && o.visible) {
          retained.visible=true;
          retained.confidence=o.confidence;
        }
        current.set(o.id,retained);
      }
    };
    reconcile("uia",desktop.ui??[],desktop.uiSample,desktop.automation!==false);
    const visual: DetectedBox[]=[...desktop.terrain?.features??[]];
    for (const f of desktop.terrain?.footholds??[]) {
      if (f.width>0) visual.push({bounds:{x:f.x,y:f.y-1,width:f.width,height:1},line:true,role:"baseline"});
      else if (f.height) visual.push({bounds:{x:f.x,y:f.y,width:1,height:f.height},role:"rail"});
    }
    reconcile("vision",visual,desktop.terrain?.sample,!!desktop.terrain);
    for (const o of this.objects) {
      if (!current.has(o.id) && !this.removed.has(o.id)) this.removed.set(o.id,"window gone");
    }
    this.objects=[...current.values()];
    const tracks=nativeTracks({...desktop,ui:[],terrain:null,windows:desktop.windows.map(f=>windows.get(f)!),
      taskbars:desktop.taskbars.map(f=>windows.get(f)!)},area,radius);
    for (const t of tracks) t.object=current.get(t.windowId.split("/")[0]);
    for (const o of this.objects) if (o.source!=="window") tracks.push(...edges(o));
    return monitors.length===1 ? tracks : tracks.flatMap(t=>onDisplays(t,monitors));
  }
}
