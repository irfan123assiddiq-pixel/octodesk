import { describe, expect, it } from "vitest";
import type { WindowSnapshot } from "./desktop";
import type { Point } from "./geometry";
import { gripSurfaces } from "./grip";
import { fitOctopus, Octopus } from "./octopus";
import { solveTentacle } from "./tentacle";

const rest = { x: 270, y: 180, radius: 36 };
const step = 1 / 60;
const root = { x: 0, y: 0 };
const links = () => Array.from({ length: 16 }, (_, i) => ({ x: i * 6, y: 0 }));

function lengths(joints: readonly Point[]) {
  return joints.slice(1).map(({ x, y }, i) => Math.hypot(x - joints[i].x, y - joints[i].y));
}

describe("tentacle constraints", () => {
  it.each([0, .001, 22, 77, 89.99999, 90, 99, 108])("locks both ends at distance %d", distance => {
    const joints = links();
    const tip = { x: 0, y: distance };
    expect(solveTentacle(joints, root, 90, 1.2, tip)).toBe(true);
    expect(joints[0]).toEqual(root);
    expect(joints[15].x).toBeCloseTo(tip.x, 7);
    expect(joints[15].y).toBeCloseTo(tip.y, 7);
    for (const length of lengths(joints)) expect(length).toBeCloseTo(Math.max(90, distance) / 15, 7);
  });

  it("releases only above the configured limit and restores resting lengths", () => {
    const joints = links();
    const anchor = { x: 105, y: 0 };
    expect(solveTentacle(joints, root, 90, 1.25, anchor)).toBe(true);
    expect(solveTentacle(joints, root, 90, 1.1, anchor)).toBe(false);
    expect(joints[15]).not.toEqual(anchor);
    for (const length of lengths(joints)) expect(length).toBeCloseTo(6, 9);
  });

  it("separates coincident joints without a division by zero", () => {
    const joints = links().map(() => ({ ...root }));
    solveTentacle(joints, root, 90, 1);
    for (const length of lengths(joints)) expect(length).toBeCloseTo(6, 9);
  });

  it("keeps a moving tip pinned through repeated folding and stretching", () => {
    const joints = links();
    const tip = joints[15];
    let worstError = 0;
    for (let i = 0; i < 2000; i++) {
      const distance = 53 * (1 + Math.cos(i * .11));
      const anchor = { x: distance * Math.cos(i * .03), y: distance * Math.sin(i * .03) };
      solveTentacle(joints, root, 90, 1.2, anchor);
      worstError = Math.max(worstError, Math.hypot(tip.x - anchor.x, tip.y - anchor.y));
      for (const length of lengths(joints)) {
        worstError = Math.max(worstError, Math.abs(length - Math.max(distance, 90) / 15));
      }
    }
    expect(worstError).toBeLessThan(1e-7);
  });
});

function ledge(x: number, y: number, width = 20): WindowSnapshot {
  return { id: "notes", bounds: { x, y, width, height: 150 }, state: "open", maximized: false };
}

describe("octopus", () => {
  it("has eight distinct roots and grips moving visible edges independently", () => {
    const pet = new Octopus(rest);
    const arms = pet.pose.arms;
    expect(arms).toHaveLength(8);
    expect(new Set(arms.map(arm => arm.joints[0].x)).size).toBe(8);
    const tip = (i: number) => arms[i].joints[15];
    const left = ledge(tip(0).x - 10, tip(0).y);
    const right = { ...ledge(tip(1).x - 10, tip(1).y), id: "code" as const };
    const tick = (windows: WindowSnapshot[]) => pet.advance(step, rest, undefined, gripSurfaces(windows));
    tick([left, right]);
    expect(arms[0].grip?.windowId).toBe("notes");
    expect(arms[1].grip?.windowId).toBe("code");
    const pinned = { ...tip(1) };
    left.bounds.x -= 4;
    tick([left, right]);
    expect(tip(0).x).toBeCloseTo(left.bounds.x + 10);
    expect(tip(1).x).toBeCloseTo(pinned.x);
    left.bounds.x -= 200;
    tick([left, right]);
    expect(arms[0].grip).toBeUndefined();
    expect(arms[1].grip).toBeDefined();
    tick([left, right, { ...ledge(pinned.x - 15, pinned.y - 10, 30), id: "chat" }]);
    expect(arms[1].grip).toBeUndefined();
  });

  it("applies a smaller stretch limit to an existing grip on the next step", () => {
    const pet = new Octopus(rest);
    const arm = pet.pose.arms[0];
    const tip = arm.joints[15];
    const edge = ledge(tip.x - 10, tip.y);
    pet.advance(step, rest, undefined, gripSurfaces([edge]));
    const restLength = 1.98 * rest.radius;
    edge.bounds.x = arm.joints[0].x - restLength * 1.1 - 10;
    pet.advance(step, rest, undefined, gripSurfaces([edge]));
    expect(arm.grip).toBeDefined();
    expect(lengths(arm.joints)[0]).toBeGreaterThan(restLength / 15);
    pet.setMaxStretch(1);
    pet.advance(step, rest, undefined, gripSurfaces([edge]));
    expect(arm.grip).toBeUndefined();
    for (const length of lengths(arm.joints)) expect(length).toBeCloseTo(restLength / 15);
  });

  it("advances the same pose at 30, 60 and 144 Hz and bounds catch-up", () => {
    function run(hz: number) {
      const pet = new Octopus(rest);
      for (let i = 0; i < hz * 3; i++) pet.advance(1 / hz, { x: 400, y: 130 }, root);
      return pet.pose;
    }
    expect(run(30)).toEqual(run(60));
    expect(run(144)).toEqual(run(60));
    const pet = new Octopus(rest);
    expect(pet.advance(600, rest)).toBe(6);
    expect(pet.advance(step, rest)).toBe(1);
    expect(pet.advance(NaN, rest)).toBe(0);
  });

  it("springs toward a target, follows the pointer, blinks and reopens", () => {
    const pet = new Octopus(rest);
    const target = { x: 540, y: 80 };
    pet.advance(step, target, root);
    expect(pet.pose.body.x).toBeGreaterThan(rest.x);
    expect(pet.pose.body.x).toBeLessThan(target.x);
    expect(pet.pose.gaze.x).toBeLessThan(0);
    let closed = false;
    for (let i = 1; i < 200; i++) {
      pet.advance(step, target);
      if (pet.pose.openness < .05) closed = true;
    }
    expect(closed).toBe(true);
    expect(pet.pose.openness).toBe(1);
    expect(Math.abs(pet.pose.body.x - target.x)).toBeLessThan(3);
  });

  it("remains finite and conserves free link lengths during repeated jumps", () => {
    const pet = new Octopus(rest);
    const sizes = pet.pose.arms.map(arm => lengths(arm.joints)[0]);
    let worstError = 0;
    for (let i = 0; i < 3600; i++) {
      const target = { x: i % 120 < 60 ? 1600 : 70, y: 600 + 500 * Math.sin(i * .04) };
      pet.advance(step, target, target);
      pet.pose.arms.forEach(({ joints }, index) => {
        for (const length of lengths(joints)) {
          worstError = Math.max(worstError, Math.abs(length - sizes[index]));
        }
      });
    }
    expect(worstError).toBeLessThan(1e-8);
    expect(Number.isFinite(pet.pose.gaze.x + pet.pose.gaze.y + pet.pose.tilt)).toBe(true);
  });

  it("keeps the body and relaxed arms inside a small work area", () => {
    const target = fitOctopus(rest, { width: 98, height: 40 });
    expect(target.x + 2.2 * target.radius).toBeLessThanOrEqual(98);
    expect(target.y + 2.35 * target.radius).toBeCloseTo(40);
  });

  it.each([.9, NaN, Infinity])("rejects invalid maximum stretch %s", ratio => {
    expect(() => new Octopus(rest).setMaxStretch(ratio)).toThrow(RangeError);
  });
});
