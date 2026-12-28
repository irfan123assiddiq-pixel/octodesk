import { describe, expect, it } from "vitest";
import { boundaries, distance, gravity, jumpArc, Navigation, segment, type Stop } from "./navigation";
import { Personality } from "./utility";
import { Roamer, type State } from "./roaming";
import { nativeTracks, type DesktopGeometry } from "../desktopGeometry";

const area = { x: -200, y: -100, width: 640, height: 440 };
const r = 15;
const ledge = segment("title", "a", "top", { x: -110, y: 130 }, { x: 120, y: 130 });
const ledgeB = segment("window", "b", "top", { x: 190, y: 95 }, { x: 360, y: 95 });
const home = { x: 0, y: 130 - 1.86 * r, track: ledge };
const graph = new Navigation(area, r, [ledge, ledgeB, ...boundaries(area, "taskbar")]);
const start = { x: 0, y: -40 };

describe("surface navigation", () => {
  it("plans a feasible jump between two windows, with both endpoints on the arc", () => {
    const nav = new Navigation(area, r, [ledge, ledgeB]);
    const path = nav.routes(home).find(route => route.destination.track === ledgeB)!.path();
    const next = path.findIndex(p => p.via === "jump");
    expect(next).toBeGreaterThan(0);
    const a = path[next-1], b = path[next];
    const { vx, vy, duration: t } = jumpArc(a, b, r, nav.ceiling)!;
    expect(a.x + vx*t).toBeCloseTo(b.x);
    expect(a.y + vy*t + gravity(r)*t*t/2).toBeCloseTo(b.y);
  });

  it("does not plan across an unreachable gap or through a low ceiling", () => {
    const far = segment("window", "c", "top", { x: 340, y: 260 }, { x: 400, y: 260 });
    const nav = new Navigation(area, r, [ledge, far]);
    expect(nav.nodes.some(n => n.track === far)).toBe(true);
    expect(nav.routes(home).every(route => route.destination.track === ledge)).toBe(true);
    expect(jumpArc(home, { x: 80, y: home.y }, r, home.y - 1)).toBeUndefined();
    expect(jumpArc(home, { x: 80, y: home.y - 9*r }, r, -400)).toBeUndefined();
  });

  it("uses only exposed native geometry, taskbar and optional temporary footholds", () => {
    const snap: DesktopGeometry = {
      overlay: null, workArea: area, terrain: null,
      windows: [0,1].map(zOrder => ({ zOrder, bounds: { x: -90+zOrder, y: 10, width: 210-2*zOrder, height: 200-zOrder } })),
      taskbars: [{ zOrder: 2, bounds: { x: -200, y: 340, width: 640, height: 48 } }],
    };
    const tracks = nativeTracks(snap, area);
    expect(tracks.filter(t => t.kind === "window")).toHaveLength(4);
    expect(tracks.some(t => t.kind === "taskbar")).toBe(true);
    expect(tracks.some(t => t.kind === "foothold")).toBe(false);
    snap.terrain = { rgb: [24,30,40], footholds: [{x:10,y:20,width:40}] };
    expect(nativeTracks(snap, area).find(t => t.kind === "foothold")?.end).toEqual({ x:50, y:20 });
  });
});

describe("utility and recovery", () => {
  it("abandons a stranded foothold too short for a route and finds the floor", () => {
    const speck = segment("foothold", "tip", "top", { x: -3, y: 130 }, { x: 3, y: 130 });
    const nav = new Navigation(area, r, [speck, ...boundaries(area)]);
    const ai = new Roamer(nav, start, 20);
    const visits = new Set<string>();
    for (let i = 0; i < 45; i++) {
      ai.advance(.1);
      if (ai.support) visits.add(ai.support.track.windowId);
    }
    expect([...visits]).toEqual(["tip", "floor", "open"]);
  });

  it("limits a pursuit even if the pointer keeps moving", () => {
    const ai = new Roamer(new Navigation(area, r, boundaries(area)), { x: 0, y: 300 }, 1, {free:0,ui:0,edge:0,cursor:1});
    Object.assign(ai.mind.needs, { energy: .45, boredom: 0, curiosity: .1, playfulness: 1, confidence: 1 });
    let following = 0;
    for (let i = 0; i < 600; i++) {
      ai.advance(1/60, { x: i < 140 ? 280 : 220, y: 300 });
      if (ai.activity === "follow cursor") following++;
    }
    expect(following).toBeGreaterThan(60);
    expect(following).toBeLessThanOrEqual(3.2*60 + 1);
  });

  it("reacts to a sudden nearby approach, recovers and ignores immediate repeats", () => {
    const ai = new Roamer(graph, start, 128);
    const away = { x: 320, y: 60 };
    for (let i = 0; i < 15; i++) ai.advance(.1, away);
    ai.advance(.1, ai.position);
    expect(ai.state).toBe("startled");
    expect(ai.mind.needs.fear).toBeGreaterThan(.8);
    for (let i = 0; i < 6; i++) ai.advance(.1, away);
    expect(ai.state).toBe("recover");
    ai.advance(.1, ai.position);
    expect(ai.state).toBe("recover");
  });

  it("changes choices with fatigue and refuses to pursue on cooldown", () => {
    const mind = new Personality(1024);
    mind.needs.energy = .05;
    mind.needs.fatigue = 1;
    expect(mind.choose(6, true)).toBe("sleep");
    Object.assign(mind.needs, { energy: .8, fatigue: 0, fear: 0, curiosity: 1, playfulness: 1, confidence: 1, boredom: 0 });
    let pursuits = 0;
    for (let i = 0; i < 30; i++) {
      if (mind.choose(8, true).includes("cursor")) pursuits++;
    }
    expect(pursuits).toBe(1);
  });

  it("favors a fresh destination over backtracking", () => {
    const mind = new Personality(2);
    const recent: Stop = { ...home, x: -90 };
    const fresh: Stop = { ...home, x: 90 };
    mind.remember(recent);
    const routes = [recent, fresh].map(destination => ({ destination, cost: 90, path: () => [] }));
    expect(mind.select(routes, home, r, "wander")?.destination).toEqual(fresh);
  });

  it("falls from a lost grip, lands on the next surface, recovers and replans", () => {
    const ai = new Roamer(graph, start, 128);
    for (let i = 0; i < 15; i++) ai.advance(.1);
    expect(ai.support?.track).toBe(ledge);
    ai.updateGraph(new Navigation(area, r, boundaries(area, "taskbar")));
    expect(ai.state).toBe("fall");
    const states = new Set<State>();
    for (let i = 0; i < 120; i++) {
      ai.advance(.1);
      states.add(ai.state);
    }
    expect(states.has("land")).toBe(true);
    expect(states.has("recover")).toBe(true);
    expect(states.has("walk") || states.has("crawl")).toBe(true);
  });

  it("matches seeded trajectories at 30 and 144 FPS without cursor input", () => {
    function run(fps: number) {
      const ai = new Roamer(graph, start, 9876);
      for (let i = 0; i < 20*fps; i++) ai.advance(1/fps);
      return [ai.position, ai.mind.needs, ai.state];
    }
    expect(run(30)).toEqual(run(144));
  });

  it("follows surface routes independently for three simulated minutes with bounded motion", () => {
    const ai = new Roamer(graph, start, 201, {free:0,ui:0,edge:1,cursor:0});
    const states = new Set<State>();
    const visits = new Set<string>();
    const needs = {...ai.mind.needs};
    let maxStep = 0;
    for (let i = 0; i < 10800; i++) {
      const last = { ...ai.position };
      ai.advance(1/60);
      maxStep = Math.max(maxStep, distance(ai.position, last));
      states.add(ai.state);
      if (ai.support) visits.add(ai.support.track.windowId);
    }
    expect(maxStep).toBeLessThanOrEqual(24*r/60+.01);
    expect(visits.size).toBeGreaterThan(3);
    for (const state of ["jump", "climb", "hang", "observe", "sleep", "wake"] as const) {
      expect(states.has(state), state).toBe(true);
    }
    for (const [key, value] of Object.entries(ai.mind.needs)) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
      expect(value).not.toBe(needs[key as keyof typeof needs]);
    }
  });
});
