import { describe, expect, it } from "vitest";
import { activeWindow, MockDesktop, type WindowId, type WindowSnapshot } from "./desktop";
import { visibleEdges } from "./edges";

function win(id: WindowId, x: number, y: number, width: number, height: number): WindowSnapshot {
  return { id, bounds: { x, y, width, height }, maximized: false, state: "open" };
}

const notes = win("notes", 10, 10, 100, 80);
const code = win("code", 30, 0, 20, 40);
const chat = win("chat", 70, 0, 10, 110);

function notesEdges(...above: WindowSnapshot[]) {
  return visibleEdges([notes, ...above]).filter(edge => edge.windowId === "notes");
}

describe("visible window edges", () => {
  it("splits the top and bottom borders at multiple higher windows", () => {
    const edges = notesEdges(code, chat);
    const spans = (side: string) => edges.filter(edge => edge.side === side)
      .map(edge => [edge.start.x, edge.end.x]);
    expect(spans("top")).toEqual([[10, 30], [50, 70], [80, 110]]);
    expect(spans("bottom")).toEqual([[10, 70], [80, 110]]);
  });

  it("subtracts overlapping covers once from both vertical sides", () => {
    const edges = notesEdges(win("code", 0, 20, 120, 40), win("chat", 0, 35, 110, 40));
    for (const side of ["left", "right"]) {
      const spans = edges.filter(edge => edge.side === side).map(edge => [edge.start.y, edge.end.y]);
      expect(spans).toEqual([[10, 20], [75, 90]]);
    }
  });

  it("removes exactly coincident edges only for the covered window", () => {
    const same = { ...notes, id: "chat" as const };
    expect(visibleEdges([notes, same])).toEqual(visibleEdges([same]));
    expect(visibleEdges([same, notes])).toEqual(visibleEdges([notes]));
  });

  it("ignores touching, interior and hidden rectangles", () => {
    expect(notesEdges(win("code", 0, 0, 10, 100), win("chat", 10, 90, 100, 5))).toEqual(notesEdges());
    expect(notesEdges(win("code", 30, 30, 20, 20))).toEqual(notesEdges());
    expect(visibleEdges([notes, { ...code, state: "closed" }, { ...chat, state: "minimized" }]))
      .toEqual(notesEdges());
  });
});

describe("mock desktop snapshots", () => {
  it.each([[390, 744], [800, 500], [1366, 648], [1920, 960]])(
    "keeps the initial circle clear of all three windows at %i × %i",
    (width, height) => {
      const { windows, circle } = new MockDesktop().snapshot({ width, height }, 48);
      expect(windows).toHaveLength(3);
      for (const { bounds: rect } of windows) {
        const dx = Math.max(rect.x - circle.x, circle.x - rect.x - rect.width, 0);
        const dy = Math.max(rect.y - circle.y, circle.y - rect.y - rect.height, 0);
        expect(Math.hypot(dx, dy)).toBeGreaterThanOrEqual(circle.radius);
      }
    },
  );

  it("raises a window, then exposes what was behind it when minimized", () => {
    const model = new MockDesktop();
    const windows = () => model.snapshot({ width: 800, height: 500 }, 46).windows;
    const initial = windows();
    expect(activeWindow(initial)).toBe("code");
    model.raise("notes");
    model.raise("notes");
    expect(windows().map(win => win.id)).toEqual(["chat", "code", "notes"]);
    model.toggleMaximize("notes");
    expect(visibleEdges(windows()).map(edge => edge.windowId)).toEqual(Array(4).fill("notes"));
    model.hide("notes", "minimized");
    expect(activeWindow(windows())).toBe("code");
    expect(visibleEdges(windows())).toEqual(visibleEdges(initial.slice(1)));
    model.raise("notes");
    model.toggleMaximize("notes");
    expect(windows()[2].bounds).toEqual(initial[0].bounds);
  });

  it("preserves user placement across a temporary small viewport", () => {
    const model = new MockDesktop();
    const area = { width: 1000, height: 500 };
    model.placeWindow("notes", { x: 500, y: 250, width: 400, height: 200 }, area);
    model.placeCircle({ x: 100, y: 400 }, area);
    const before = model.snapshot(area, 50);
    const small = model.snapshot({ width: 300, height: 200 }, 42);
    expect(small.taskbar).toEqual({ x: 0, y: 200, width: 300, height: 42 });
    expect(small.circle).toMatchObject({ x: 30, y: 160 });
    for (const { bounds } of small.windows) {
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(300);
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(small.taskbar.y);
    }
    expect(model.snapshot(area, 50)).toEqual(before);
  });
});
