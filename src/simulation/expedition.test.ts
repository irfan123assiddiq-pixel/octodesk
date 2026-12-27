import { expect, it } from "vitest";
import { nativeTracks, type DesktopGeometry } from "../desktopGeometry";
import { distance, Navigation } from "./navigation";
import { Roamer } from "./roaming";

// No live screen input. Signed coordinates, a dock, two windows, fragments
// of editor lines, a toolbar, a rail and a slowly moving pointer.
it("explores a synthetic desktop for six minutes without perimeter or motion loops", () => {
  const area = { x: -1600, y: -120, width: 1600, height: 900 };
  const workArea = { ...area, height: 852 };
  const desktop: DesktopGeometry = {
    workArea, monitors: [area], overlay: null, terrain: null, taskbarSide: "bottom",
    taskbars: [{ zOrder: 0, bounds: { ...area, y: 732, height: 48 } }],
    windows: [
      { zOrder: 1, bounds: { x: -1460, y: 70, width: 670, height: 510 } },
      { zOrder: 2, bounds: { x: -710, y: -40, width: 620, height: 610 } },
    ],
    ui: [
      ...Array.from({length: 8}, (_, i) => ({
        bounds: { x: -1380, y: 168+i*34, width: 300+(i%3)*82, height: 18 }, line: true,
      })),
      { bounds: { x: -650, y: 10, width: 105, height: 27 }, line: false },
      { bounds: { x: -112, y: 110, width: 14, height: 365 }, line: false },
    ],
  };
  const r = 18;
  const ai = new Roamer(new Navigation(area, r, nativeTracks(desktop,area,r), true),
    {x: -800, y: 732-1.86*r}, 8128);
  ai.startAtDock();
  const visited = new Set<number>();
  let edge = 0, stuck = 0, active = 0, progressAt = 0, realGrips = 0;
  let last = {...ai.position};
  const seconds = 360;
  for (let tick = 0; tick < seconds*60; tick++) {
    const t = tick/60;
    ai.advance(1/60, {x: -810+430*Math.cos(t*.11), y: 346+230*Math.sin(t*.19)});
    const x = (ai.position.x-area.x)/area.width, y = (ai.position.y-area.y)/area.height;
    if (x < 0 || x >= 1 || y < 0 || y >= 1) throw new Error("Left display at " + t);
    visited.add(Math.floor(x*5)+Math.floor(y*4)*5);
    if (Math.min(x,y,1-x,1-y) < .1) edge++;
    if (ai.path.length) active++;
    if (ai.pet.pose.arms.some(a=>a.stroke.anchor && a.stroke.contact?.windowId.startsWith("uia/"))) {
      realGrips++;
    }
    if (!ai.path.length || distance(last,ai.position) >= r) {
      last = {...ai.position};
      progressAt = t;
    } else if (t - progressAt >= 5) {
      stuck++;
      progressAt = t;
    }
  }
  const counts = ai.exploration.counts;
  console.log(JSON.stringify({seed:8128, seconds, counts, visited:visited.size,
    edgeSeconds:edge/60, withDestinationSeconds:active/60, uiHoldSeconds:realGrips/60,
    stalledStrokes:ai.stallRecoveries, stuck}));
  expect(counts.free).toBeGreaterThan(5);
  expect(counts.ui).toBeGreaterThan(1);
  expect(counts.edge).toBeGreaterThan(0);
  expect(visited.size).toBeGreaterThanOrEqual(15);
  expect(edge).toBeLessThan(seconds*60*.34);
  expect(realGrips).toBeGreaterThan(60);
  expect(ai.stallRecoveries).toBe(0);
  expect(stuck).toBe(0);
}, 15000);
