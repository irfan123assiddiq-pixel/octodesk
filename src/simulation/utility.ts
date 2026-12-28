import { clamp, type Point } from "./geometry";
import { distance, type Route, type Stop } from "./navigation";
import { tuning } from "./tuning";

export type Activity = "wander" | "explore" | "observe" | "investigate cursor" | "follow cursor" | "rest" | "sleep";
export interface Needs {
  curiosity: number; energy: number; boredom: number; playfulness: number;
  fear: number; fatigue: number; confidence: number; attention: number;
}

const unit = (v: number) => clamp(v, 0, 1);

export class Personality {
  readonly needs: Needs = {
    curiosity: tuning.curiosity, energy: .85, boredom: .66, playfulness: .72, fear: .04, fatigue: .1, confidence: .68,
    attention: .25,
  };
  private recent: Stop[] = [];
  private last?: Activity;
  private cursorCooldown = 0;
  private pauseCooldown = 0;

  constructor(private seed: number) {}

  // All variation is drawn at decision boundaries, never per rendered frame.
  random() {
    this.seed = (Math.imul(1664525, this.seed) + 1013904223) >>> 0;
    return this.seed / 4294967296;
  }

  tick(dt: number, state: string, moving: boolean) {
    const n = this.needs;
    const sleep = state === "sleep";
    const rest = state === "rest";
    const active = moving || state === "climb" || state === "hang";
    this.cursorCooldown -= dt;
    this.pauseCooldown -= dt;
    n.energy = unit(n.energy + dt * (sleep ? .107 : rest ? .055 : active ? -.014 : -.004));
    n.fatigue = unit(n.fatigue + dt * (sleep ? -.14 : rest ? -.063 : active ? .017 : .004));
    n.boredom = unit(n.boredom + dt * (active ? -.018 : sleep ? -.04 : .108));
    n.curiosity = unit(n.curiosity + dt * (tuning.curiosity*(.023 + .04*n.boredom) - .024*n.fear));
    n.attention = unit(n.attention + dt * (state === "observe" ? .3 : active ? -.085 : -.18));
    n.confidence = unit(n.confidence + dt * (.012 - n.fear * .08));
    n.fear = unit(n.fear - dt * .095);
    n.playfulness = unit(n.playfulness + dt * (sleep ? .077 : .045 * n.energy - .032 * n.fatigue - .017));
  }

  remember(stop: Stop) {
    this.recent.unshift(stop);
    this.recent.length = Math.min(12, this.recent.length);
    this.needs.curiosity *= .76;
    this.needs.boredom *= .45;
  }

  choose(cursorDistance: number, canTravel: boolean): Activity {
    const n = this.needs;
    const close = this.cursorCooldown <= 0 && cursorDistance > 3 && cursorDistance < 20;
    const scores: [Activity, number][] = [
      ["explore", canTravel ? .24 + .5*n.curiosity + .34*n.boredom + .15*n.confidence - .55*n.fear : -1],
      ["wander", canTravel ? .34 + .29*n.playfulness + .26*n.energy + .27*n.boredom - .24*n.fear : -1],
      ["observe", .31 + .37*n.curiosity + .4*n.fear - .44*n.boredom],
      ["investigate cursor", close && canTravel ? .14 + .79*n.curiosity - .6*n.fear : -1],
      ["follow cursor", close && canTravel ? .01 + .61*n.playfulness + .35*n.confidence - n.fear : -1],
      ["rest", .05 + .43*n.fatigue + .43*(1-n.energy) + .49*n.fear],
      ["sleep", n.energy < .32 || n.fatigue > .72 ? 1.31 - .35*n.fear : -1],
    ];
    let best: Activity = "observe", high = -Infinity;
    for (const [activity, base] of scores) {
      const quiet = activity === "rest" || activity === "observe";
      const penalty = (this.last === activity ? .18 : 0) + (quiet && this.pauseCooldown > 0 ? .7 : 0);
      const score = base - penalty + this.random() * .36;
      if (score > high) { high = score; best = activity; }
    }
    if (best.includes("cursor")) this.cursorCooldown = 18 + this.random() * 18;
    if (best === "observe" || best === "rest") this.pauseCooldown = 6;
    this.last = best;
    return best;
  }

  select(routes: Route[], from: Point, r: number, activity: Activity, cursor?: Point): Route | undefined {
    let best: Route | undefined;
    let high = -Infinity;
    const n = this.needs;
    for (const route of routes) {
      const dest = route.destination;
      const length = distance(from, dest) / r;
      const visual = dest.track.kind === "foothold";
      if (length < (visual ? .45 : 2.3) || route.cost > r * (activity === "explore" ? 35 : 18)) continue;
      const recent = this.recent.findIndex(s => distance(s, dest) < r * 3);
      const same = this.recent.findIndex(s => s.track.windowId === dest.track.windowId && s.track.side === dest.track.side);
      const risk = dest.track.side === "top" ? 0 : 1;
      const goal = activity.includes("cursor") && cursor
        ? -Math.abs(distance(dest, cursor) / r - 3) * .62
        : -Math.abs(length - (visual ? 3 : activity === "explore" ? 15 : 6)) * .085;
      const score = goal + (same < 0 ? n.curiosity + .4 : -.6 / (1 + same))
        - (recent < 0 ? 0 : 5 / (1 + recent * .3))
        + risk * (n.confidence * .45 - n.fear - n.fatigue)
        - .04 * (route.cost / r - length) + this.random() * .95;
      if (score > high) { best = route; high = score; }
    }
    return best;
  }

  visited(id: string) {
    return this.recent.slice(0, 3).some(s => s.track.windowId === id);
  }
}

