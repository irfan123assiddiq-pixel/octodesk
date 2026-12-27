import { clamp, type Point } from "./geometry";
import type { Motion } from "./motion";
import { contactOffset, distance, gravity, horizontal, jumpArc, Navigation, segment, trackKey, type Stop, type Track, type Waypoint } from "./navigation";
import { Support, real, type PhysicalState } from "./support";
import { Personality, type Activity } from "./utility";
import { crossings, Exploration, openStop, screenOf } from "./exploration";
import { Octopus } from "./octopus";
import { tuning } from "./tuning";

export type State = Activity | "walk" | "crawl" | "climb" | "hang" | "reach" |
  "jump" | "fall" | "land" | "wake" | "startled" | "recover";

const dt = 1 / 60;

export class Roamer {
  pet: Octopus;
  readonly exploration: Exploration;
  readonly physics = new Support();
  private airborneTime=0;
  private clearY=-Infinity;
  private lostId?:string;
  private attention?:Point;
  private notice=0;
  private noticeCooldown=0;
  private seekAfterDrag=false;
  private direction?: Point;
  private stalled = 0;
  stallRecoveries = 0;
  private glance = 0;
  private lookAgain = 0;
  readonly mind: Personality;
  readonly position: Point;
  readonly velocity: Point = { x: 0, y: 0 };
  state: State = "observe";
  activity: Activity = "observe";
  path: Waypoint[] = [];
  support?: Stop;
  private remainder = 0;
  private hold = .65;
  private speed = 0;
  private slow = false;
  private flight?: { start: Point; time: number; duration: number; vx: number; vy: number };
  private cursor?: Point;
  private surpriseCooldown = 0;
  private followTime = 0;
  private retarget = 0;
  private reassess = 0;
  private lastGoal?: Point;
  private dropped?: string;

  constructor(public graph: Navigation, start: Point, seed = Math.random() * 4294967296,
    weights = tuning.weights) {
    this.mind = new Personality(seed);
    this.position = { x: start.x, y: start.y };
    this.pet = new Octopus({...this.position,radius:graph.radius});
    this.exploration = new Exploration(weights);
    if (!graph.tracks.some(t=>t.side==="top")) this.support=openStop(this.position);
  }

  get destination() { return this.path[this.path.length - 1]; }

  get physicalState():PhysicalState {
    if (this.flight) return "jumping";
    if (this.state==="fall") return this.physics.probe ? "airborne reaching" :
      this.lostId && this.airborneTime<.1 ? "losing grip" : "falling";
    if (this.state==="land") return "landing";
    if (this.state==="recover") return "recovering";
    if (this.physics.catching>0) return "catching";
    if (this.physics.slipping>0) return "slipping";
    if (this.physics.moving>0) return "swinging";
    if (this.side==="bottom") return "hanging";
    if (this.side==="left" || this.side==="right") return "climbing";
    if (this.speed>0) return "crawling";
    return this.support?.track.kind==="free" ? "background" : "supported";
  }

  get respondingToObject() {
    return this.physics.holds.length>0 || !!this.lostId ||
      !!(this.support && real(this.support.track)) ||
      this.pet.pose.arms.some(a=>a.stroke.anchor && a.stroke.contact);
  }

  get motion(): Motion {
    if (this.state === "climb" && this.support?.track.kind === "foothold" &&
      horizontal(this.support.track)) return "reach";
    switch (this.state) {
      case "walk": case "crawl":
        if (this.direction && Math.abs(this.direction.x)<.36 && !this.side) return "reach";
        return (this.direction?.x ?? this.velocity.x) < 0 ? "walk left" : "walk right";
      case "sleep": case "wake": case "jump": case "fall": case "land":
      case "hang": case "climb": case "reach": return this.state;
      case "startled": return "startle";
      case "observe": case "investigate cursor": case "explore": return "look";
      default: return "idle";
    }
  }

  get side() { return this.support?.track.kind === "free" ? undefined : this.support?.track.side; }

  // Startup and tray reset share the same physical placement. Start with a
  // short walk along the dock, without snapping an unrelated drag onto it.
  startAtDock() {
    const r = this.graph.radius;
    const track = this.graph.tracks.find(t => t.kind === "taskbar" &&
      ["floor", "ceiling", "west", "east"].includes(t.windowId));
    if (!track) return;
    const cross = horizontal(track) ? "y" : "x";
    const along = horizontal(track) ? "x" : "y";
    const normal = track.start[cross] + contactOffset(track, r)[cross];
    if (Math.abs(this.position[cross] - normal) > 1.1) return;
    const goal = { ...this.position, track, via:"along" as const };
    goal[cross] = normal;
    const direction = this.mind.random() < .5 ? -1 : 1;
    goal[along] = clamp(goal[along] + direction * 6*r, track.start[along] + 2*r, track.end[along] - 2*r);
    this.support = { ...this.position, track };
    this.activity = "wander";
    this.path = [goal];
    this.slow = false;
    this.wait("wander", .13);
  }

  // A DPI or pixel-scale change alters physical lengths. Keep the planner,
  // memory and destination but replant at the new physical body center.
  resize(graph: Navigation, center: Point) {
    const target = this.destination;
    this.graph = graph;
    this.pet = new Octopus({...center,radius:graph.radius});
    this.place(center,.18);
    // Windows may have already placed the resized center on the far
    // side of the seam. Recompute only the crossings still ahead of it.
    if (target) {
      const steps = crossings(graph.displays,center,target,graph.radius);
      if (steps) this.path = [...steps, {...openStop(target),via:"free"}];
    }
  }

  updateGraph(graph: Navigation, removed?:ReadonlyMap<string,string>) {
    this.graph = graph;
    const r=graph.radius;
    if (this.noticeCooldown<=0) {
      const near=graph.tracks.filter(t=>t.object?.visible && t.object.attention>.65)
        .map(t=>({x:clamp(this.position.x,t.start.x,t.end.x),y:clamp(this.position.y,t.start.y,t.end.y),t}))
        .filter(p=>distance(this.position,p)<10*r)
        .sort((a,b)=>b.t.object!.attention-a.t.object!.attention ||
          distance(this.position,a)-distance(this.position,b))[0];
      if (near) {
        this.attention=near;
        this.notice=.7;
        this.noticeCooldown=2.2;
        this.mind.needs.attention=1;
        if (!this.seekAfterDrag && !this.path.length && this.support?.track.kind==="free" &&
            this.state==="observe" && near.t.object?.source!=="window" && distance(this.position,near)<2.1*r) {
          const offset=contactOffset(near.t,r);
          if (distance(this.position,{x:near.x+offset.x,y:near.y+offset.y})<.8*r) this.perch(near.t,1.4);
        }
      }
    }
    if (this.physics.refresh(this.pet,graph.tracks,removed)) return this.loseGrip();
    // A short real pulling stroke can turn into a sustained ride if its
    // object begins to move. Unrelated probes never supply fall support.
    const planted=this.pet.pose.arms.map(a=>a.stroke.anchor);
    this.pet.validateContacts(graph.tracks);
    if (this.support && !this.physics.holds.length) {
      for (const [i,arm] of this.pet.pose.arms.entries()) {
        const {anchor,contact}=arm.stroke;
        const before=planted[i];
        if (!anchor || !before || !contact || distance(anchor,before)<.02*r) continue;
        const track=graph.tracks.find(t=>t.windowId===contact.windowId && t.side===contact.side);
        if (track && this.physics.attach(this.pet,i,track,anchor,0)) {
          const h=this.physics.holds[this.physics.holds.length-1];
          h.rest={x:this.position.x-before.x,y:this.position.y-before.y};
          this.physics.moving=.65;
          if (this.physics.holds.length===1) this.support={...this.position,track};
          this.path=[];
          this.hold=1;
          this.state="observe";
          if (this.physics.holds.length===3) break;
        }
      }
    }
    if (this.support && !graph.retain(this.support)) {
      const remaining=this.physics.holds[0];
      if (!remaining) return this.loseGrip();
      this.support={...this.position,track:remaining.track};
      this.path=[];
      this.hold=.7;
    }
    let previous = this.support;
    for (const next of this.path) {
      // Two endpoints can survive on opposite sides of a new unstable gap.
      if (!graph.retain(next) || (next.via === "along" && previous &&
          trackKey(previous.track) !== trackKey(next.track))) {
        if (this.flight || !this.support) return this.loseGrip();
        if (this.path[0].via === "free" && this.path.every(p=>screenOf(p,graph.displays)>=0)) {
          this.path = this.path.map(p=>({...openStop(p),via:"free"}));
          return;
        }
        this.path = [];
        return this.wait("observe", .3);
      }
      previous = next;
    }
  }

  private wait(state: State, duration: number) {
    this.state = state;
    this.hold = duration;
    this.stalled = 0;
    this.speed = this.velocity.x = this.velocity.y = 0;
  }

  private loseGrip() {
    this.lostId=this.support?.track.windowId;
    this.clearY=this.position.y+.3*this.graph.radius;
    this.seekAfterDrag=false;
    this.airborneTime=0;
    this.physics.clear();
    this.pet.resetContacts();
    this.dropped = this.support && trackKey(this.support.track);
    this.path = [];
    this.support = undefined;
    this.flight = undefined;
    this.hold = this.speed = 0;
    this.state = "fall";
    this.mind.needs.fear = Math.max(this.mind.needs.fear, .38);
  }

  // Only direct placement by the user can reset the world position.
  place(point: Point, grace = 2.4) {
    this.physics.clear();
    this.clearY=-Infinity;
    this.lostId=undefined;
    this.airborneTime=0;
    this.seekAfterDrag=grace>0;
    this.dropped = undefined;
    this.stalled = 0;
    this.position.x = point.x;
    this.position.y = point.y;
    this.flight = undefined;
    this.support = grace > 0 ? openStop(point) : undefined;
    this.pet.resetContacts();
    this.path = [];
    this.activity = "observe";
    this.wait("observe", grace);
  }

  // Adopt an exposed real surface within reach without moving the body.
  perch(track:Track, duration=2.5) {
    if (!this.graph.tracks.includes(track) || !real(track) || this.flight || this.lostId ||
        this.physics.holds.length) return false;
    this.physics.plant(this.pet,track,this.graph.tracks);
    if (!this.physics.holds.length) return false;
    this.path=[];
    this.support={...this.position,track};
    this.activity="observe";
    this.hold=duration;
    this.state=track.side==="bottom"?"hang":"observe";
    this.seekAfterDrag=false;
    return true;
  }

  advance(seconds: number, pointer?: Point) {
    if (!Number.isFinite(seconds) || seconds <= 0) return false;
    this.remainder += Math.min(.1, seconds);
    if (pointer && this.cursor && this.surpriseCooldown <= 0 && this.support &&
        distance(pointer, this.position) < 3 * this.graph.radius &&
        distance(pointer, this.cursor) > this.graph.radius * 1.4) {
      this.mind.needs.fear = .94;
      this.mind.needs.attention = 1;
      this.mind.needs.confidence *= .7;
      this.path = [];
      this.activity = "observe";
      this.surpriseCooldown = 9;
      this.wait("startled", .5);
    }
    this.cursor = pointer && { ...pointer };
    const stepped = this.remainder >= dt - 1e-10;
    while (this.remainder >= dt - 1e-10) {
      this.remainder -= dt;
      this.exploration.tick(dt,this.position,this.graph.displays);
      this.direction = undefined;
      this.step();
      this.pet.behavior.drive = this;
      const focus = this.physics.probe?.point ?? (this.state==="fall" || this.path[0]?.via==="drop" ?
        {x:this.position.x,y:this.position.y+3*this.graph.radius} :
        this.state === "startled" || this.activity.includes("cursor") || this.glance > 0
        ? this.cursor : this.notice>0 ? this.attention : this.path[0]);
      const next = this.path[0]?.track;
      this.pet.follow(this.position,this.velocity,focus,this.graph.tracks,{
        support:this.physics,
        surface: next?.kind !== "free" ? next : undefined,
        direction:this.direction, resting:this.state==="sleep"||this.state==="rest",
        airborne:this.state==="fall"||this.state==="jump",
      });
      if (this.physics.holds.length && this.physics.refresh(this.pet,this.graph.tracks)) this.loseGrip();
    }
    return stepped;
  }

  private step() {
    this.surpriseCooldown -= dt;
    this.followTime -= dt;
    this.retarget -= dt;
    this.reassess -= dt;
    this.glance -= dt;
    this.notice-=dt;
    this.noticeCooldown-=dt;
    this.lookAgain -= dt;
    this.mind.tick(dt, this.state, this.speed > 0 || !!this.flight);
    if (this.cursor && this.lookAgain <= 0 && this.state !== "sleep" &&
        distance(this.position,this.cursor) < this.graph.radius*12) {
      this.glance = .35 + .7*this.mind.needs.attention;
      this.lookAgain = 6 + 7*this.mind.needs.curiosity;
      this.mind.needs.attention = .9;
    }
    if (this.seekAfterDrag && this.state==="observe" && !this.path.length && this.hold<=.18) {
      this.seekAfterDrag=false;
      const r=this.graph.radius;
      const nearby=this.graph.tracks.filter(t=>real(t) && t.kind!=="taskbar" && t.object?.visible!==false)
        .map(t=>{
          const offset=contactOffset(t,r);
          return {t,d:Math.hypot(this.position.x-clamp(this.position.x,t.start.x,t.end.x)-offset.x,
            this.position.y-clamp(this.position.y,t.start.y,t.end.y)-offset.y)};
        }).sort((a,b)=>a.d-b.d);
      for (const {t,d} of nearby) {
        if (d>=.75*r || this.perch(t,3.5)) break;
      }
    }
    if (this.support && real(this.support.track) && this.hold>0 && !this.path.length) {
      this.physics.plant(this.pet,this.support.track,this.graph.tracks);
    }
    if (this.physics.holds.length) {
      const displays=this.graph.displays;
      const screen=displays[screenOf(this.position,displays)];
      if (!this.physics.integrate(this.pet,this.position,this.velocity,dt)) return this.loseGrip();
      if (screen && screenOf({x:Math.round(this.position.x),y:Math.round(this.position.y)},displays)<0) {
        // A trailing arm can still be visible after the leading one has
        // crossed the edge of a monitor. Keep the body on the last display.
        this.position.x=clamp(this.position.x,screen.x,screen.x+screen.width-1);
        this.position.y=clamp(this.position.y,screen.y,screen.y+screen.height-1);
      }
      if (this.physics.moving>0) this.hold=Math.max(this.hold,.5);
    }
    if (this.hold > 0) {
      this.hold -= dt;
      if (this.hold > 0) return;
      if (this.state === "sleep") return this.wait("wake", .72);
      if (this.state === "land" || this.state === "wake" || this.state === "startled") {
        return this.wait("recover", .32 + this.mind.needs.fear * .5);
      }
    }
    if (this.flight) return this.fly();
    if (!this.support) return this.fall();

    // Finish jumps and reaches before reconsidering a destination.
    if (this.state === "reach" && this.path.length) return this.move();
    if (this.path.length && this.reassess <= 0) {
      this.reassess = 1.25;
      const { energy, fatigue } = this.mind.needs;
      if (energy < .16 || fatigue > .9) this.path = [];
    }
    if (this.activity === "follow cursor" && this.path.length) {
      if (this.followTime <= 0 || !this.cursor) {
        this.path = [];
        this.activity = "observe";
        return this.wait("observe", .75);
      }
      if (this.retarget <= 0 && this.lastGoal && distance(this.cursor, this.lastGoal) > 3*this.graph.radius) {
        this.path = [];
        this.decide(true);
        return;
      }
    }
    if (!this.path.length) return this.decide(false);
    this.move();
  }

  private decide(pursuit: boolean) {
    if (!this.support) return;
    const r = this.graph.radius;
    const mind = this.mind;
    this.activity = pursuit ? "follow cursor" : mind.choose(Infinity,true);
    switch(this.activity) {
      case "observe": return this.wait("observe", (.7 + mind.random()*1.45)*tuning.pauseScale);
      case "rest": return this.wait("rest",(2.3+mind.random()*2.8)*tuning.restScale);
      case "sleep": return this.wait("sleep",(6+mind.random()*3)*tuning.restScale);
    }
    const home = this.support;
    if (home.track.kind==="foothold" && !this.graph.nodes.some(n=>trackKey(n.track)===trackKey(home.track))) return this.loseGrip();
    const goal = this.exploration.select(this.graph,this.position,mind,this.cursor,pursuit);
    if (!goal) return this.wait("observe",.45);
    if (goal.category==="cursor") this.activity = pursuit || mind.random()<mind.needs.playfulness ? "follow cursor" : "investigate cursor";
    else if (pursuit) this.activity="wander";
    const destination = goal.stop;
    const distanceToGoal = distance(this.position,destination);
    // Retain short contact routes and ballistic transfers. A distant or
    // disconnected destination can always be reached with virtual holds.
    let route: Waypoint[] | undefined;
    if (this.graph.displays.length===1 && home.track.kind!=="free" && destination.track.kind!=="free") {
      const scenic = goal.category==="edge" && this.graph.seekWindows &&
        this.exploration.weights.free===0;
      const local = this.graph.routes(home,scenic ? Infinity : Math.min(32*r,distanceToGoal*1.6+6*r));
      route = local.find(candidate=>candidate.destination === destination)?.path();
    }
    // Approach one end and pull along the final ledge, even when the
    // previous destination was in open space.
    if (!route && destination.track.kind !== "free") {
      const approach = this.graph.nodes.filter(n=>n.track===destination.track &&
        distance(n,destination) > 1.3*r && distance(n,destination) < 5*r &&
        screenOf(n,this.graph.displays)===screenOf(destination,this.graph.displays))
        .sort((a,b)=>distance(a,this.position)-distance(b,this.position))[0];
      if (approach) route = [...goal.steps,{...approach,via:"free"},{...destination,via:"along"}];
    }
    this.path = route ?? [...goal.steps, {...destination,via:"free"}];
    if (this.path.length>1 && distance(this.path[0],this.position)<.05*r) this.path.shift();
    if (this.path[0].via==="free") this.support=openStop(this.position);
    this.slow = distanceToGoal<r*9 && mind.random() > mind.needs.energy*.62;
    if (this.activity === "follow cursor") {
      if (!pursuit) this.followTime = 3.2;
      this.lastGoal = this.cursor;
      this.retarget = .72;
    }
    this.reassess = 1.25;
    this.wait(this.activity, pursuit ? .05 : (.12+mind.random()*.26)*tuning.pauseScale);
  }

  private move() {
    this.physics.clear();
    const next = this.path[0];
    const r = this.graph.radius;
    const p = this.position;
    const d = distance(p, next);
    if (next.via === "drop") {
      this.support = undefined;
      this.speed = this.velocity.x = this.velocity.y = 0;
      return this.fall();
    }
    if (next.via === "jump") {
      const arc = jumpArc(p, next, r, this.graph.ceiling);
      if (!arc) {
        this.path = [];
        return this.wait("observe", .3);
      }
      this.flight = { ...arc, start: { ...p }, time: 0 };
      this.support = undefined;
      this.mind.needs.playfulness *= .9;
      return this.fly();
    }
    const side = next.track.side;
    const steppingUp = this.support?.track.kind === "foothold" && next.track.kind === "foothold" &&
      side === "top" && this.side === "top" && next.y < p.y;
    this.state = next.via==="free" ? (this.slow ? "crawl" : "walk") :
      next.via === "reach" ? (steppingUp ? "climb" : "reach") : side === "bottom" ? "hang"
      : side !== "top" ? "climb" : this.slow ? "crawl" : "walk";
    if (d < .001) return this.arrive(next,false);
    const direction = {x:(next.x-p.x)/d,y:(next.y-p.y)/d};
    this.direction = direction;
    // Keep a rail's normal reaction on surfaces. In open space off-axis
    // tension steers the body as well. Only real contractions supply drive.
    const force = this.pet.traction;
    const drive = Math.max(0,force.x*direction.x + force.y*direction.y);
    const accel = tuning.maxAcceleration*r;
    const speedLimit = r*tuning.cruiseSpeed*(this.slow ? .53 : .76+.24*this.mind.needs.energy);
    const cap = Math.min(speedLimit,Math.sqrt(2*accel*d)*.8);
    const v = this.velocity;
    const forward = v.x*direction.x + v.y*direction.y;
    const normal = v.y*direction.x - v.x*direction.y;
    const display = this.graph.displays[screenOf(p,this.graph.displays)];
    const inOpen = display && p.x-display.x>2*r && display.x+display.width-p.x>2*r &&
      p.y-display.y>2*r && display.y+display.height-p.y>2*r;
    const lateral = next.via === "free" && d > 2*r && inOpen ?
      (force.y*direction.x - force.x*direction.y)*tuning.sidewaysPull : 0;
    const thrust = Math.min(drive-forward*tuning.damping,(cap-forward)/dt);
    const steer = d <= 2*r ? -normal/dt : lateral - normal*9;
    const k = Math.min(1,accel / Math.max(.001,Math.hypot(thrust,steer)));
    const along = Math.max(0,forward + thrust*k*dt);
    const across = normal + steer*k*dt;
    v.x = direction.x*along - direction.y*across;
    v.y = direction.y*along + direction.x*across;
    this.speed = Math.hypot(v.x,v.y);
    this.stalled = this.speed < .08*r ? this.stalled+dt : 0;
    if (this.stalled>1.55) {
      this.stallRecoveries++;
      this.pet.resetContacts();
      this.stalled=0;
      this.path=[];
      this.support=openStop(p);
      return this.wait("recover",.15);
    }
    if (d <= along*dt+.001) return this.arrive(next,false);
    p.x += v.x*dt;
    p.y += v.y*dt;
    if (next.via==="free") this.support=openStop(p);
    else if (next.via === "along") this.support = { ...p, track: next.track };
  }

  private fly() {
    const f = this.flight!;
    const time = Math.min(f.duration, f.time += dt);
    const g = gravity(this.graph.radius);
    this.velocity.x = f.vx;
    this.velocity.y = f.vy + g * time;
    this.state = this.velocity.y < 0 ? "jump" : "fall";
    this.position.x = f.start.x + f.vx * time;
    this.position.y = f.start.y + f.vy * time + g * time * time / 2;
    if (time >= f.duration) {
      this.flight = undefined;
      // A landing target may have moved since takeoff. Keep the launch
      // momentum instead of snapping to an updated route endpoint.
      if (distance(this.path[0],this.position)>.05*this.graph.radius ||
          this.path[0].track.object?.visible===false) return this.loseGrip();
      this.arrive(this.path[0], true);
    }
  }

  private fall() {
    this.state = "fall";
    const r = this.graph.radius;
    const p = this.position;
    this.airborneTime+=dt;
    this.velocity.x*=Math.exp(-tuning.airDrag*dt);
    this.velocity.y = Math.min(tuning.terminalSpeed*r, this.velocity.y + (gravity(r)-tuning.airDrag*this.velocity.y)*dt);
    const display = this.graph.displays[screenOf(p,this.graph.displays)] ?? this.graph.area;
    const nextX=clamp(p.x+this.velocity.x*dt,Math.min(p.x,display.x+r),Math.max(p.x,display.x+display.width-r));
    const nextY = p.y + this.velocity.y * dt;
    const landing = this.graph.landing(p, nextY, this.dropped,nextX,this.lostId,this.clearY);
    if (landing) {
      if (this.path.length && trackKey(landing.track) !== trackKey(this.path[0].track)) this.path = [];
      return this.arrive(landing, true);
    }
    p.x=nextX;
    if (this.airborneTime>=tuning.catchDelay && this.velocity.y>0 && !this.path.length) {
      const caught=this.physics.reach(this.pet,this.graph.tracks,this.lostId,dt);
      if (caught) {
        this.support={...p,track:caught};
        this.state="reach";
        this.activity="observe";
        this.hold=1.35;
        this.clearY=-Infinity;
        this.lostId=this.dropped=undefined;
        return;
      }
    }
    const bottom = display.y + display.height - 1.86*r;
    if (nextY < bottom) p.y = nextY;
    else {
      // A user can drag the body past the floor or beyond a side wall.
      // Ease back to safety rather than snapping it to an arbitrary node.
      const floor = this.graph.tracks.find(s => s.windowId === "floor");
      if (!floor || Math.abs(floor.start.y-bottom-1.86*r)>1) {
        const floor=segment("boundary","display-floor","top",
          {x:display.x,y:display.y+display.height},{x:display.x+display.width,y:display.y+display.height});
        this.arrive({x:p.x,y:bottom,track:floor},true);
        return;
      }
      const x = this.graph.inside(p).x;
      p.x += clamp(x - p.x, -r*dt*5, r*dt*5);
      p.y += clamp(bottom - p.y, -r*dt*5, r*dt*5);
      if (p.x === x && p.y === bottom) this.arrive({ track: floor, x, y: bottom }, true);
    }
  }

  private arrive(stop: Stop, landed: boolean, continuing = false) {
    this.clearY=-Infinity;
    if (landed) {
      this.pet.impact(this.velocity.y);
      this.physics.clear();
    }
    this.lostId=undefined;
    this.airborneTime=0;
    this.seekAfterDrag=false;
    this.dropped = undefined;
    this.position.x = stop.x;
    this.position.y = stop.y;
    this.support = stop;
    this.path.shift();
    if (!landed && this.path[0]?.via === "along" && stop.track === this.path[0].track &&
        this.velocity.x*(this.path[0].x-stop.x)+this.velocity.y*(this.path[0].y-stop.y)>0) continuing=true;
    if (!continuing) this.speed = this.velocity.x = this.velocity.y = 0;
    if (!this.path.length) this.mind.remember(stop);
    if (landed) return this.wait("land", .23);
    if (!this.path.length) {
      const state = stop.track.side === "bottom" ? "hang" : "observe";
      const interest = this.exploration.category === "ui" ? this.mind.needs.curiosity*.65 : 0;
      this.wait(state, (.55 + interest + this.mind.random() * 1.25)*tuning.pauseScale);
    }
  }
}
