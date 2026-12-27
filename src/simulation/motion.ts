import type { Point } from "./geometry";
import type { Surface } from "./grip";

export const motions = ["idle", "blink", "look", "walk left", "walk right", "climb", "hang",
  "reach", "jump", "fall", "land", "sleep", "wake", "startle"] as const;
export type Motion = typeof motions[number];

export interface Animation {
  motion: Motion;
  frame: number;
  beat: number;
  rotation: number;
}

export class Behavior {
  readonly animation: Animation = { motion: "idle", frame: 0, beat: 0, rotation: 0 };
  preview?: Motion;
  drive?: { motion: Motion; side?: Surface["side"] };
  private still = 0;
  private reaction = 0;
  private since = 0;
  private lastPointer?: Point;
  private turnRate = 0;

  startle() { this.reaction = 28; }

  update(tick: number, velocity: Point, pointer: Point | undefined, surface?: Surface["side"]) {
    const a = this.animation;
    const { x, y } = velocity;
    const moved = pointer && (!this.lastPointer || Math.hypot(
      pointer.x - this.lastPointer.x, pointer.y - this.lastPointer.y) > 2);
    if (moved) this.lastPointer = { ...pointer };
    this.still = moved || Math.hypot(x, y) > 12 ? 0 : this.still + 1;

    let motion: Motion = "idle";
    const elapsed = tick - this.since;
    if (this.reaction > 0) {
      this.reaction--;
      motion = "startle";
    } else if ((a.motion === "sleep" && this.still === 0) || (a.motion === "wake" && elapsed < 42)) {
      motion = "wake";
    } else if (surface === "bottom") motion = "hang";
    else if (surface === "right" || surface === "left") motion = "climb";
    else if (Math.abs(y) > Math.max(55, Math.abs(x))) motion = y > 0 ? "fall" : "jump";
    else if (a.motion === "fall" || (a.motion === "land" && elapsed < 24)) motion = "land";
    else if (Math.abs(x) > 16) motion = x < 0 ? "walk left" : "walk right";
    else if (this.still > 1200) motion = "sleep";
    else if (surface) motion = "reach";
    else if (this.still % 480 > 392) motion = "look";

    motion = this.preview ?? this.drive?.motion ?? motion;
    if (motion !== a.motion) this.since = tick;
    a.motion = motion;
    a.frame = Math.floor(tick / 6);
    a.beat = Math.floor((tick - this.since) / 6);
    const held = this.preview ? undefined : this.drive?.side;
    const target = motion === "hang" || held === "bottom" ? 2 :
      motion === "climb" || held === "left" || held === "right" ? ((held ?? surface) === "right" ? 1 : -1) : 0;
    const angle = (target-a.rotation)*Math.PI/2;
    const delta = Math.atan2(Math.sin(angle),Math.cos(angle))*2/Math.PI;
    this.turnRate += (delta * .045 - this.turnRate * .38);
    a.rotation += Math.max(-.084, Math.min(.084, this.turnRate));
  }
}

// Local tangent deflections, before the chain is constrained to its grip.
export function bend(motion: Motion, phase: number, sign: number, u: number, time: number) {
  const stride = Math.sin(time * 9 + phase * 2 - u * 2);
  switch (motion) {
    case "walk left": case "walk right":
      return stride * .65 * u + (motion === "walk left" ? 1 : -1) * sign * .38;
    case "climb": return .63 * stride - sign * .25;
    case "hang": return .22 * Math.sin(time * 3 + phase) - .24 * u;
    case "reach": return -.64 * Math.max(0, Math.sin(time * 3 + phase)) * u;
    case "jump": return -.55 * u - .2;
    case "fall": return .56 * u + .27;
    case "land": return .65 * Math.max(0, Math.cos(time * 9)) + .14;
    case "sleep": return .92 * u;
    case "wake": return .52 * Math.sin(time * 7 + phase * .2);
    case "startle": return .7 + .36 * Math.sin(time * 17 + phase);
    default: return 0;
  }
}
