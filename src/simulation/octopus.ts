import { clamp, type Circle, type Point, type Size } from "./geometry";
import { findGrip, gripPoint, type Grip, type Surface } from "./grip";
import { solveTentacle } from "./tentacle";
import { Behavior, bend, type Animation } from "./motion";
import { noise, Stroke, type Intent } from "./stroke";
import { tuning } from "./tuning";
import { gravity } from "./navigation";

const STEP = 1 / 60;
const MAX_STEPS = 6;
const LINKS = 15;

// In body radii, from the outer pair to the inner pair. Angles along each
// relaxed arm are measured from straight down toward the outside.
const shapes = [
  { x: .68, y: .36, length: 1.98, angles: [26, 50, 82, 126, 165, 250] },
  { x: .51, y: .56, length: 1.73, angles: [8, 32, 63, 95, 50, -46] },
  { x: .32, y: .65, length: 1.55, angles: [2, 13, 20, 47, 36, -75] },
  { x: .12, y: .68, length: 1.28, angles: [6, 16, -6, -8, 45, 112] },
];

export interface OctopusPose {
  animation: Animation;
  body: Circle;
  arms: readonly { joints: readonly Point[]; grip?: Grip; stroke: Stroke }[];
  gaze: Point;
  openness: number;
  breath: number;
  tilt: number;
  compression: number;
  effort: number;
  eyeLag: number;
}

export function fitOctopus(target: Circle, area: Size): Circle {
  const radius = Math.min(target.radius, area.width / 4.4, area.height / 3.6);
  return {
    x: clamp(target.x, 2.2 * radius, area.width - 2.2 * radius),
    y: clamp(target.y, 1.25 * radius, area.height - 2.35 * radius),
    radius,
  };
}

class Arm {
  readonly joints = Array.from({ length: LINKS + 1 }, () => ({ x: 0, y: 0 }));
  grip?: Grip;
  private cooldown = 0;

  readonly stroke: Stroke;
  private curl = 0;
  private supported = false;
  private readonly root = {x:0,y:0};
  private readonly angles: number[];
  constructor(private shape: typeof shapes[number], private sign: number, private phase: number, private index: number) {
    this.stroke = new Stroke(index);
    this.angles=Array.from({length:LINKS},(_,i)=>{
      const index=(i+.5)/LINKS*(shape.angles.length-1);
      const k=Math.floor(index);
      return (shape.angles[k]+(shape.angles[k+1]-shape.angles[k])*(index-k))*Math.PI/180;
    });
  }

  step(body: Circle, time: number, surfaces: readonly Surface[], maxStretch: number,
    animation: Animation, intent?: Intent, recruit = false) {
    const { radius } = body;
    const { x, y, length } = this.shape;
    const rotation = animation.rotation * Math.PI / 2;
    const root=this.root;
    const c=Math.cos(rotation), s=Math.sin(rotation);
    root.x=body.x+radius*(this.sign*x*c-y*s);
    root.y=body.y+radius*(this.sign*x*s+y*c);
    const airborne = animation.motion === "jump" || animation.motion === "fall";
    if (airborne) this.grip = undefined;
    const contraction = intent ? Math.min(.19,Math.hypot(this.stroke.force.x,this.stroke.force.y)/(180*radius)) : 0;
    const support = intent?.support;
    const hold = support?.holds.find(h=>h.arm===this.index);
    const probe = support?.probe?.arm===this.index ? support.probe : undefined;
    if (this.supported) this.grip=undefined;
    this.supported=!!hold;
    let target = !hold && !probe && intent ? this.stroke.step(body,root,this.joints[LINKS],
      length*radius*maxStretch,surfaces,intent,recruit) : undefined;
    if (hold || probe) {
      const goal=hold?.anchor ?? probe!.point;
      const from=hold?.start ?? probe!.start;
      const u=hold ? Math.min(1,hold.age/Math.max(.001,hold.duration)) : probe!.time/.05;
      const k=u*u*(3-2*u);
      target={x:from.x+(goal.x-from.x)*k,y:from.y+(goal.y-from.y)*k};
      if (hold && u===1) this.grip=hold.grip;
    }
    if (intent?.direction || this.stroke.candidate || this.stroke.state === "releasing") this.grip = undefined;
    // Autonomous resting contacts must participate in load sharing. Free
    // tip latching is reserved for manual movement and animation previews.
    if (!airborne && !intent && !target && !this.grip && time >= this.cooldown && time > 0) {
      const stepping = animation.motion === "hang" || animation.motion === "climb" ||
        animation.motion.startsWith("walk") || animation.motion === "reach";
      this.grip = findGrip(surfaces, this.joints[LINKS], radius * (stepping ? .46 : .19), body);
    }
    const anchor = target ?? (this.grip && gripPoint(surfaces, this.grip));
    this.curl += ((this.stroke.state === "curling" || intent?.resting ? tuning.curl :
      this.stroke.state === "recovering" ? .42 : 0) - this.curl)*.09;
    const drift = noise(time*.86 + this.phase*12);
    const trailing = intent?.direction && !this.stroke.working;
    const stride = intent?.direction ? 0 : 1;
    const searching = this.stroke.state === "searching" ? .34 * drift : 0;
    const flutter = noise(time*1.68 + this.phase*23);

    // Follow the traveling bend in angle space. A large displacement of the
    // root cannot collapse all the joints into the same spot this way.
    let oldX = this.joints[0].x;
    let oldY = this.joints[0].y;
    const dragX = time && radius ? Math.tanh(4 * (root.x - oldX) / radius) : 0;
    const dragY = time && radius ? Math.tanh(4 * (root.y - oldY) / radius) : 0;
    let px = root.x;
    let py = root.y;
    for (let i = 1; i <= LINKS; i++) {
      const u = (i - .5) / LINKS;
      const wave = Math.sin(time * (1.48 + this.phase*.12) - u * 4 + this.phase) * (.05 + .14 * u)
        + .29 * drift * u + (this.curl*2.3 + searching + .33*flutter) * u*u;
      const drag = (dragY * .73 - this.sign * dragX) * (.22 + .77 * u) * (trailing ? 2.1 : 1);
      const desired = this.angles[i-1] + wave + drag - this.sign * rotation
        + (stride ? bend(animation.motion, this.phase, this.sign, u, time + drift*.18) : 0);
      const joint = this.joints[i];
      const previous = Math.atan2(this.sign * (joint.x - oldX), joint.y - oldY);
      oldX = joint.x;
      oldY = joint.y;
      // Turn through the shorter arc, with more lag near the tip.
      const delta = desired - previous;
      const turn = Math.atan2(Math.sin(delta), Math.cos(delta));
      const response = clamp(.48 - u*tuning.tipLag, .07, .48);
      const theta = time === 0 ? desired : previous + turn * response * (trailing ? .56 : 1);
      px += this.sign * Math.sin(theta) * length * radius / LINKS;
      py += Math.cos(theta) * length * radius / LINKS;
      joint.x = px;
      joint.y = py;
    }

    const span = length * radius;
    const held = solveTentacle(this.joints, root, span*(1-contraction), maxStretch/(1-contraction), anchor);
    if (intent) this.stroke.tension(root,this.joints[LINKS],held);
    if (this.grip && !held) {
      this.grip = undefined;
      this.cooldown = time + .35;
    }
  }
}

export class Octopus {
  readonly behavior = new Behavior();
  readonly pose: OctopusPose;
  private readonly arms = shapes.flatMap((shape, i) => [
    new Arm(shape, -1, i * 1.7, i*2), new Arm(shape, 1, i * 1.7 + .95, i*2+1),
  ]);
  private readonly velocity = { x: 0, y: 0 };
  private maxStretch = tuning.maxStretch;
  private rebound = 0;
  private ticks = 0;
  private remainder = 0;
  private blinkAt = 2.8;
  private recruitAt = 0;

  constructor(target: Circle) {
    this.pose = {
      animation: this.behavior.animation, body: { ...target }, arms: this.arms, gaze: { x: 0, y: 0 },
      openness: 1, tilt: 0, breath: 0, effort:0, compression:0, eyeLag:0,
    };
    for (const arm of this.arms) arm.step(target, 0, [], this.maxStretch, this.pose.animation);
  }

  setMaxStretch(ratio: number) {
    if (!Number.isFinite(ratio) || ratio < 1) {
      throw new RangeError("maxStretch must be a finite ratio of at least 1");
    }
    this.maxStretch = ratio;
  }

  get reach() {
    return this.pose.body.radius * Math.max(...shapes.map(({ x, y, length }) =>
      Math.hypot(x, y) + length * this.maxStretch));
  }

  armReach(index:number) {
    return shapes[Math.floor(index/2)].length*this.pose.body.radius*this.maxStretch;
  }

  impact(speed:number) {
    this.rebound += Math.min(11,Math.abs(speed)/this.pose.body.radius*.55);
  }

  get traction() {
    let x = 0, y = 0;
    for (const {stroke} of this.arms) {
      x += stroke.force.x;
      y += stroke.force.y;
    }
    return {x,y};
  }

  resetContacts() {
    this.recruitAt = 0;
    for (const arm of this.arms) {
      arm.stroke.reset();
      arm.grip = undefined;
    }
  }

  validateContacts(surfaces: readonly Surface[]) {
    for (const arm of this.arms) {
      arm.stroke.validate(surfaces, arm.joints[LINKS]);
      if (arm.grip && !gripPoint(surfaces, arm.grip)) arm.grip = undefined;
    }
  }

  // Autonomous motion integrates the forces of the preceding fixed step.
  // Manual drag and animation previews retain the original target spring.
  follow(position: Point, velocity: Point, focus: Point | undefined, surfaces: readonly Surface[], intent: Intent) {
    this.pose.body.x = position.x;
    this.pose.body.y = position.y;
    this.velocity.x = velocity.x;
    this.velocity.y = velocity.y;
    this.step(position,focus,surfaces,intent);
  }

  /** Accept elapsed seconds. Drop excess time after a stalled or hidden frame. */
  advance(seconds: number, target: Point, pointer?: Point, surfaces: readonly Surface[] = []) {
    if (!Number.isFinite(seconds) || seconds <= 0) return 0;
    this.remainder += Math.min(seconds, MAX_STEPS * STEP);
    const count = Math.min(MAX_STEPS, Math.floor((this.remainder + 1e-10) / STEP));
    this.remainder -= count * STEP;
    for (let i = 0; i < count; i++) this.step(target, pointer, surfaces);
    return count;
  }

  private step(target: Point, pointer: Point | undefined, surfaces: readonly Surface[], intent?: Intent) {
    const time = ++this.ticks * STEP;
    const { body, gaze } = this.pose;
    const r = body.radius;
    const breath = Math.sin(time * 2.05 + noise(time*.35)*.45);
    const dx = target.x + r * .044 * Math.sin(time * 1.17) - body.x;
    const dy = target.y + r * (.065 * breath + .035 * Math.sin(time * 1.1)) - body.y;
    // Semi-implicit spring integration with damping close to critical.
    if (!intent) {
      this.velocity.x += (245 * dx - 26 * this.velocity.x) * STEP;
      this.velocity.y += (245 * dy - 26 * this.velocity.y) * STEP;
      body.x += this.velocity.x * STEP;
      body.y += this.velocity.y * STEP;
    }
    this.pose.breath = breath;
    const force = this.traction;
    const holds=intent?.support?.holds ?? [];
    for (const h of holds) {
      force.x+=h.force.x;
      force.y+=h.force.y-gravity(r)*tuning.mass/holds.length;
    }
    const effort = Math.min(1,Math.hypot(force.x,force.y)/(35*r));
    this.pose.effort += (effort-this.pose.effort)*.24;
    const bracing = this.arms.some(a=>a.stroke.state==="extending" || a.stroke.state==="gripping");
    const squash = (bracing ? .7 : 0) * (1-this.pose.effort) - this.pose.effort;
    this.rebound += ((squash-this.pose.compression)*190 - this.rebound*15)*STEP;
    this.pose.compression += this.rebound*STEP;
    const lean = this.velocity.x/(24*r) + force.x/(520*r);
    this.pose.tilt += (.04 * noise(time*1.1) + clamp(lean, -.26, .26) - this.pose.tilt)*.16;
    const blink = time - this.blinkAt;
    const phase = clamp(blink < .075 ? 1 - blink/.075 : (blink-.075)/.125, 0, 1);
    this.pose.openness = phase*phase*(3-2*phase);
    if (blink >= .2) {
      this.blinkAt += noise(this.ticks) > .7 ? .31 : 4.1 + 1.8*noise(time*7.2);
    }

    const lookX = pointer ? pointer.x - body.x : .65 * r * Math.sin(time * 1.4);
    const lookY = pointer ? pointer.y - body.y : .32 * r * Math.sin(time * .85);
    const distance = Math.max(2 * r, Math.hypot(lookX, lookY), 1e-6);
    gaze.x += (lookX / distance - gaze.x) * .19;
    gaze.y += (lookY / distance - gaze.y) * .19;
    this.pose.eyeLag += (gaze.x - this.pose.eyeLag)*.095;
    const grip = this.arms.find(arm => arm.grip)?.grip;
    this.behavior.update(this.ticks, this.velocity, pointer, grip?.side);
    // Stagger recruitment even after a long idle when every arm is ready.
    // Roots facing away from the destination get longer trailing intervals.
    const dir = intent?.direction;
    let slots = tuning.workingArms;
    if (dir) for (const arm of this.arms) if (arm.stroke.working) slots--;
    for (const [i, arm] of this.arms.entries()) {
      const root = arm.joints[0];
      const leading = dir && ((root.x-body.x)*dir.x + (root.y-body.y)*dir.y)/r;
      const recruit = slots > 0 && time >= this.recruitAt && leading !== undefined &&
        (leading > -.35 || noise(i*5+time*2.3) > -.35);
      const working = arm.stroke.working;
      arm.step(body, time, surfaces, this.maxStretch, this.pose.animation, intent, recruit);
      if (!working && arm.stroke.working) this.recruitAt = time + .066 + .033*noise(time*7+i);
    }
  }
}
