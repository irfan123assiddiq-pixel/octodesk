import { expect, it } from "vitest";
import { Behavior, motions } from "./motion";
import { Octopus } from "./octopus";
import { GRID, palette, pixels } from "../view/octopus";
import { localSurfaces } from "../desktopGeometry";

const center = { x: 24, y: 20, radius: 9 };

it("keeps 60 physics steps per second and quantizes artwork to ten frames", () => {
  const pet = new Octopus(center);
  for (let i = 1; i <= 60; i++) {
    pet.advance(1 / 60, center);
    expect(pet.pose.animation.frame).toBe(Math.floor(i / 6));
  }
});

it("uses distinct animated sequences on a limited indexed grid", () => {
  const sequences = new Set<string>();
  for (const motion of motions) {
    const pet = new Octopus(center);
    pet.behavior.preview = motion;
    const sequence = [];
    for (let i = 0; i < 14; i++) {
      pet.advance(.1, center);
      const grid = pixels(pet.pose);
      expect(grid.length).toBe(GRID ** 2);
      expect(Math.max(...grid)).toBeLessThan(palette.length);
      sequence.push(grid.join(""));
    }
    expect(new Set(sequence).size).toBeGreaterThan(1);
    sequences.add(sequence.join("/"));
  }
  expect(sequences.size).toEqual(motions.length);
  expect(palette.length - 1).toBeLessThanOrEqual(16);
});

it("responds to movement, contacts, inactivity, waking and surprise", () => {
  const behavior = new Behavior();
  function update(tick: number, x = 0, y = 0, side?: "bottom" | "left") {
    behavior.update(tick, { x, y }, undefined, side);
    return behavior.animation.motion;
  }
  expect(update(1, -60)).toBe("walk left");
  expect(update(2, 60)).toBe("walk right");
  expect(update(3, 0, -100)).toBe("jump");
  expect(update(4, 0, 100)).toBe("fall");
  expect(update(5)).toBe("land");
  expect(update(6, 0, 0, "left")).toBe("climb");
  expect(update(7, 0, 0, "bottom")).toBe("hang");
  for (let i = 8; i <= 1300; i++) update(i);
  expect(behavior.animation.motion).toBe("sleep");
  expect(update(1301, 20)).toBe("wake");
  behavior.startle();
  expect(update(1302)).toBe("startle");
});

it("maps visible desktop grips to sprite units at fractional DPI", () => {
  const edges = localSurfaces({
    overlay: { x: -500, y: 0, width: 120, height: 120 },
    windows: [{ zOrder: 0, bounds: { x: -600, y: 90, width: 400, height: 300 } }],
    taskbars: [], terrain: null,
  }, GRID);
  expect(edges.find(e => e.side === "top")?.start).toEqual({ x: -40, y: 36 });
});
