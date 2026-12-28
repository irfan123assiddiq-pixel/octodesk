import { clamp, type Point } from "./geometry";
import { anchorOn, type Grip } from "./grip";
import { distance, gravity, horizontal, type Track } from "./navigation";
import type { Octopus } from "./octopus";
import { tuning } from "./tuning";

export interface Attachment {
  arm: number;
  grip: Grip;
  track: Track;
  anchor: Point;
  local: Point;
  normal: Point;
  rest: Point;
  age: number;
  strength: number;
  tension: number;
  limit: number;
  confidence: number;
  force: Point;
  start: Point;
  duration: number;
}

export type PhysicalState = "supported" | "background" | "crawling" | "climbing" | "hanging" |
  "swinging" | "slipping" | "losing grip" | "falling" | "airborne reaching" |
  "catching" | "landing" | "recovering" | "jumping";

const normal = {
  top:{x:0,y:-1},bottom:{x:0,y:1},left:{x:-1,y:0},right:{x:1,y:0},
};
export const real = (track:Track) => track.kind!=="free" && track.kind!=="boundary";
const nearest = (t:Track,p:Point) => ({
  x:clamp(p.x,t.start.x,t.end.x), y:clamp(p.y,t.start.y,t.end.y),
});

// Persistent, load-bearing holds share the existing eight FABRIK chains
// with the short-lived strokes used to advance along a surface.
export class Support {
  readonly holds:Attachment[]=[];
  lastRelease="";
  slipping=0;
  moving=0;
  catching=0;
  probe?: {arm:number; point:Point; track:Track; time:number; start:Point};

  clear() {
    for (const hold of this.holds) this.unlink(hold);
    this.holds.length=0;
    this.probe=undefined;
    this.moving=this.catching=this.slipping=0;
  }

  private unlink(h:Attachment) {
    const object=h.track.object;
    const index=object?.attached.indexOf(h.arm) ?? -1;
    if (object && index>=0) object.attached.splice(index,1);
  }

  private detach(h:Attachment,reason:string) {
    this.lastRelease="Arm "+(h.arm+1)+" · "+reason;
    this.unlink(h);
    this.holds.splice(this.holds.indexOf(h),1);
    this.slipping=.24;
  }

  attach(pet:Octopus, arm:number, track:Track, point:Point, duration=.1) {
    const {body,arms}=pet.pose;
    const chain=arms[arm];
    if (!real(track) || !chain || this.holds.some(h=>h.arm===arm) ||
        (track.object && (!track.object.visible || track.object.confidence<.6))) return false;
    const anchor=nearest(track,point);
    if (distance(anchor,chain.joints[0])>pet.armReach(arm)) return false;
    const local={x:anchor.x-track.origin.x,y:anchor.y-track.origin.y};
    const grip={windowId:track.windowId,side:track.side,offset:horizontal(track)?local.x:local.y};
    const strength=(track.object?.strength??1)*(1-.035*arm)*tuning.gripStrength;
    this.holds.push({arm,grip,track,local,normal:normal[track.side],anchor,age:0,
      rest:{x:body.x-anchor.x,y:body.y-anchor.y},start:{...chain.joints[15]},duration,
      confidence:track.object?.confidence??1,strength,tension:0,limit:strength*body.radius*185,force:{x:0,y:0}});
    track.object?.attached.push(arm);
    chain.stroke.reset();
    return true;
  }

  plant(pet:Octopus, track:Track, tracks:Track[]) {
    if (!real(track) || this.holds.length) return;
    const {body,arms}=pet.pose;
    for (let i=0;i<arms.length && this.holds.length<3;i++) {
      const root=arms[i].joints[0];
      const p=nearest(track,root);
      if (this.holds.length===2) {
        // A nearby second object can support one arm independently.
        const other=tracks.find(t=>real(t) && t.windowId!==track.windowId &&
          t.side===track.side && distance(p,nearest(t,root))<body.radius*.85);
        if (other && this.attach(pet,i,other,root)) break;
      }
      this.attach(pet,i,track,p,.075+.018*i);
    }
  }

  // Return true only on the transition from some support to none.
  refresh(pet:Octopus, tracks:Track[], removed?:ReadonlyMap<string,string>) {
    const before=this.holds.length;
    const r=pet.pose.body.radius;
    for (const h of [...this.holds]) {
      let track:Track | undefined;
      let anchor:Point | undefined;
      for (const surface of tracks) {
        anchor=anchorOn(surface,h.grip);
        if (anchor) {track=surface;break;}
      }
      if (!track || !anchor) {
        this.detach(h,removed?.get(h.track.object?.id??h.grip.windowId) ?? "hidden or removed");
        continue;
      }
      const v=track.object?.velocity;
      const shift=distance(anchor,h.anchor);
      h.confidence=track.object?.confidence??1;
      if (h.confidence<.4) this.detach(h,"low confidence");
      else if (shift>r*1.45 || (shift>.14*r && v && Math.hypot(v.x,v.y)>r*tuning.breakSpeed)) {
        this.detach(h,"too fast");
      } else if (distance(anchor,pet.pose.arms[h.arm].joints[0])>pet.armReach(h.arm)) {
        this.detach(h,"overextended");
      } else {
        if (shift>.01) this.moving=.65;
        h.track=track;
        h.anchor=anchor;
      }
    }
    return before>0 && !this.holds.length;
  }

  integrate(pet:Octopus, position:Point, velocity:Point, dt:number) {
    const r=pet.pose.body.radius, g=gravity(r), mass=tuning.mass;
    this.slipping=Math.max(0,this.slipping-dt);
    this.moving=Math.max(0,this.moving-dt);
    this.catching=Math.max(0,this.catching-dt);
    for (const h of this.holds) h.age+=dt;
    // Each loaded limb has a spring, damping and a share of the static
    // load. Resolve the weakest overload first, then redistribute weight.
    while (this.holds.length) {
      let fx=0, fy=0, weakest:Attachment|undefined, ratio=1;
      for (const h of this.holds) {
        const n=this.holds.length;
        const dx=h.anchor.x+h.rest.x-position.x;
        const dy=h.anchor.y+h.rest.y-position.y;
        const friction=h.track.object?.friction??1;
        const swing=h.normal.y>0 || this.catching>0;
        h.force.x=((swing?68:185)*dx-velocity.x*(swing?7:19)*friction)/n;
        h.force.y=(195*dy-velocity.y*20+g*mass)/n;
        h.tension=Math.hypot(h.force.x,h.force.y);
        const load=h.tension/(h.limit*h.confidence*(this.catching>0?2.4:1));
        if (load>ratio) {ratio=load;weakest=h;}
        fx+=h.force.x;
        fy+=h.force.y;
      }
      if (weakest) {this.detach(weakest,"excess tension");continue;}
      velocity.x+=fx/mass*dt;
      velocity.y+=(fy/mass-g)*dt;
      position.x+=velocity.x*dt;
      position.y+=velocity.y*dt;
      return true;
    }
    return false;
  }

  // During a fall the outer arms sweep to either side. Central horizontal
  // platforms are handled separately by the swept landing test.
  reach(pet:Octopus, tracks:Track[], skip:string|undefined, dt:number) {
    const {body,arms}=pet.pose;
    const r=body.radius;
    if (this.probe) {
      const probe=this.probe;
      const t=tracks.find(t=>t.windowId===probe.track.windowId && t.side===probe.track.side &&
        distance(probe.point,nearest(t,probe.point))<.15*r);
      if (!t || distance(probe.point,arms[probe.arm].joints[0])>pet.armReach(probe.arm)) {
        this.probe=undefined;
        return;
      }
      if ((probe.time+=dt)<.05) return;
      this.probe=undefined;
      if (!this.attach(pet,probe.arm,t,probe.point,0)) return;
      this.catching=.55;
      return t;
    }
    let best=2.1*r;
    for (const t of tracks) {
      if (!real(t) || t.windowId===skip || t.kind==="taskbar" || t.object?.visible===false) continue;
      if (horizontal(t) && body.x>=t.start.x && body.x<=t.end.x) continue;
      const arm=body.x<t.start.x ? 1 : 0;
      const joints=arms[arm].joints;
      const point=nearest(t,{x:joints[0].x,y:body.y+1.3*r});
      const d=distance(joints[0],point);
      if (point.y<body.y-.2*r || d>=best || d>pet.armReach(arm)*.9) continue;
      if (t.twoSided && (horizontal(t) ? t.side!=="top" : t.side!==(arm?"left":"right"))) continue;
      best=d;
      this.probe={arm,point,track:t,start:{...joints[15]},time:0};
    }
  }
}
