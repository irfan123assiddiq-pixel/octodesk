import { clamp, type Circle, type Point } from "./geometry";
import { findGrip, gripPoint, type Grip, type Surface } from "./grip";
import { tuning } from "./tuning";
import type { Support } from "./support";

export type ArmState = "relaxed" | "searching" | "reaching" | "extending" | "gripping" |
  "pulling" | "releasing" | "recovering" | "curling";

export interface Intent {
  support?: Support;
  direction?: Point;
  surface?: Surface;
  resting: boolean;
  airborne: boolean;
}

// Smooth value noise. Sampling a phase does not consume the planner's RNG.
export function noise(t: number) {
  const i = Math.floor(t), f = t - i;
  const value = (n: number) => {
    const x = Math.sin(n * 127.1 + 31.7) * 43758.5453;
    return (x - Math.floor(x)) * 2 - 1;
  };
  return value(i) + (value(i + 1) - value(i)) * f*f*(3-2*f);
}

export class Stroke {
  state: ArmState = "relaxed";
  candidate?: Point;
  anchor?: Point;
  force: Point = { x:0, y:0 };
  contact?: Grip;
  private start?: Point;
  private elapsed = 0;
  private duration: number;
  private cycle = 0;
  private restLength = 0;
  private arc = 0;

  constructor(private index: number) {
    this.duration = ((index * 5) % 8) * .043;
  }

  reset() {
    this.anchor = this.candidate = this.contact = this.start = undefined;
    this.state = "relaxed";
    this.elapsed = this.force.x = this.force.y = 0;
    this.duration = ((this.index * 5) % 8) * .043;
  }

  private enter(state: ArmState, duration: number) {
    this.state = state;
    this.duration = duration * tuning.strokeSeconds / .78 *
      (1 + .24*noise(++this.cycle * 2.57 + this.index * 19));
    this.elapsed = 0;
  }

  get working() {
    return this.state === "searching" || !!this.candidate;
  }

  private release(tip: Point) {
    this.force.x = this.force.y = 0;
    this.start = {...tip};
    this.candidate = this.anchor = this.contact = undefined;
    this.enter("releasing",.095);
  }

  // Validate before applying the previous tick's force. A replacement
  // surface cannot inherit a planted tip when content moves or scrolls.
  validate(surfaces: readonly Surface[], tip: Point) {
    if (!this.contact || !this.candidate) return;
    const actual = gripPoint(surfaces, this.contact);
    if (!actual) {
      this.release(tip);
    } else {
      this.candidate = actual;
      if (this.anchor) this.anchor = actual;
    }
  }

  private search(body: Circle, root: Point, reach: number, surfaces: readonly Surface[],
    dir: Point, preferred?: Surface) {
    const r = body.radius;
    const side = this.index % 2 ? 1 : -1;
    const variation = noise(this.cycle * 3.7 + this.index * 23);
    // Fan around the mantle on an upward stroke. Other arms can plant
    // closer to the line of travel, or catch a ledge to either side.
    const spread = side * (.23 + .19*variation + .55*Math.max(0,-dir.y));
    const distance = reach * clamp(tuning.reach * (.81 + .09*variation), .55, .97);
    const along = distance / Math.hypot(1, spread);
    const probe = { x:root.x + along*(dir.x - spread*dir.y),
      y:root.y + along*(dir.y + spread*dir.x) };
    this.arc = side * (.12 + .07*variation);
    const range = {...root, radius:reach*.98};
    const tryPlant = (choices: readonly Surface[], radius: number) => {
      const grip = findGrip(choices, probe, radius, body, range);
      const point = grip && gripPoint(choices, grip);
      if (!point || Math.hypot(point.x-root.x,point.y-root.y) > reach ||
          (point.x-root.x)*dir.x+(point.y-root.y)*dir.y < .48*r) return false;
      this.contact = grip;
      this.candidate = point;
      return true;
    };
    if (preferred && tryPlant([preferred], 1.55*r)) return;
    if (tryPlant(surfaces, .88*r)) return;
    this.candidate = probe;
  }

  // Set the tip target first. Tension is evaluated only after FABRIK
  // confirms a contact within the chain's extension limit.
  step(body: Circle, root: Point, tip: Point, reach: number, surfaces: readonly Surface[],
    intent: Intent, recruit: boolean) {
    this.elapsed += 1/60;
    this.force.x = this.force.y = 0;
    const { direction: dir } = intent;
    const r = body.radius;
    if (intent.airborne) {
      if (this.working) this.release(tip);
      return;
    }
    const done = this.elapsed >= this.duration;
    const u = clamp(this.elapsed / Math.max(.001,this.duration),0,1);
    const eased = u*u*(3-2*u);
    this.validate(surfaces, tip);
    const target = this.candidate;
    if (target) {
      const length = Math.hypot(target.x-root.x,target.y-root.y);
      if (length > reach || (!dir && !this.anchor)) {
        this.release(tip);
        return this.start;
      }
      if (this.anchor) {
        if (this.state === "gripping" && done) {
          this.restLength = length;
          this.enter("pulling",.32);
        } else if (this.state === "pulling" && (done || length < .35*r ||
            (dir && (target.x-root.x)*dir.x+(target.y-root.y)*dir.y < 0))) {
          this.release(tip);
          return this.start;
        }
        return this.anchor;
      }
      if (done) {
        this.anchor = target;
        this.enter("gripping",.04);
        return target;
      }
      // One continuous arcing trajectory through both phases, with
      // zero endpoint speed. Keep intermediate targets inside reach.
      if (u >= .5) this.state = "extending";
      const from = this.start!;
      const arc = 4*eased*(1-eased)*this.arc;
      const x = from.x-root.x + (target.x-from.x)*eased - (target.y-from.y)*arc;
      const y = from.y-root.y + (target.y-from.y)*eased + (target.x-from.x)*arc;
      const k = Math.min(1,reach/Math.max(.01,Math.hypot(x,y)));
      return {x:root.x+x*k, y:root.y+y*k};
    }
    if (this.state === "releasing" && !done && this.start) {
      const k = Math.min(1,reach/Math.max(.01,Math.hypot(this.start.x-root.x,this.start.y-root.y)))*(1-.22*eased);
      return {x:root.x+(this.start.x-root.x)*k, y:root.y+(this.start.y-root.y)*k};
    }
    if (!done) return;
    if (this.state === "releasing") this.enter("recovering",.135);
    else if (!dir) this.enter(intent.resting || this.cycle%3===1 ? "curling" : "relaxed",.38);
    else if (this.state !== "searching") {
      if (recruit) this.enter("searching",.055);
      else this.enter(this.cycle%4 === 1 ? "curling" : "relaxed",.085);
    }
    else {
      this.search(body, root, reach, surfaces, dir, intent.surface);
      this.start = {...tip};
      this.enter("reaching",.20);
    }
  }

  tension(root: Point, tip: Point, held: boolean) {
    if (!this.anchor) return;
    if (!held) return this.release(tip);
    if (this.state !== "pulling") return;
    const dx = this.anchor.x-root.x, dy = this.anchor.y-root.y;
    const d = Math.max(.001,Math.hypot(dx,dy));
    const progress = Math.min(1,this.elapsed/this.duration);
    const rest = this.restLength * (1 - .88 * Math.sin(progress*Math.PI/2));
    const unload = Math.min(1,(1-progress)*5);
    const strength = tuning.pullStrength * Math.max(0,d-rest)/d * unload *
      (this.contact ? 1 : tuning.adhesion);
    this.force.x = strength * dx;
    this.force.y = strength * dy;
  }
}
