import { clamp, fitCircle, fitWindow, type Circle, type Point, type Rect, type Size } from "./geometry";

export type WindowId = "notes" | "code" | "chat";
type WindowState = "open" | "minimized" | "closed";

export interface WindowSnapshot {
  id: WindowId;
  bounds: Rect;
  maximized: boolean;
  state: WindowState;
}

export interface DesktopSnapshot {
  workArea: Size;
  taskbar: Rect;
  /** Back to front. The last open window is active. */
  windows: WindowSnapshot[];
  circle: Circle;
}

export function activeWindow(windows: WindowSnapshot[]): WindowId | undefined {
  return windows.filter(win => win.state === "open").pop()?.id;
}

function initialLayout(area: Size) {
  // Keep the windows grouped on wide displays and stagger them on narrow ones.
  const w = Math.min(1660, area.width);
  const h = Math.min(860, area.height);
  const offsetX = (area.width - w) / 2;
  const offsetY = (area.height - h) / 2;
  if (w < 620 || area.height > w * 1.15) {
    return {
      notes: { x: .04 * w, y: offsetY + .03 * h, width: .71 * w, height: .335 * h },
      chat: { x: .22 * w, y: offsetY + .345 * h, width: .74 * w, height: .325 * h },
      code: { x: .055 * w, y: offsetY + .65 * h, width: .84 * w, height: .325 * h },
      circle: { x: .865 * w, y: offsetY + .18 * h, radius: clamp(.068 * w, 18, 32) },
    };
  }

  const compact = w < 960;
  const notesWidth = Math.min(.37 * w, clamp(w * .31, 294, 460));
  const chatWidth = Math.min(.345 * w, clamp(w * .275, 254, 390));
  const left = offsetX + w * (compact ? .045 : .075);
  const right = area.width - left - chatWidth;
  const height = Math.min(.475 * h, clamp(h * .45, 236, 340));
  return {
    notes: {
      x: left, y: offsetY + h * .095, width: notesWidth, height,
    },
    chat: {
      x: right, y: offsetY + h * .14, width: chatWidth, height,
    },
    code: {
      x: offsetX + w * (compact ? .242 : .28), y: offsetY + h * .46,
      width: clamp(w * (compact ? .38 : .346), 270, 540), height,
    },
    circle: {
      x: (left + notesWidth + right) / 2 - w * .022,
      y: offsetY + h * .245, radius: clamp(Math.min(w, h * 1.8) * .029, 26, 42),
    },
  };
}

function roundedBounds(rect: Rect, area: Size): Rect {
  return fitWindow({
    x: Math.round(rect.x), y: Math.round(rect.y),
    width: Math.round(rect.width), height: Math.round(rect.height),
  }, area);
}

export class MockDesktop {
  private order: WindowId[] = ["notes", "chat", "code"];
  private states = new Map<WindowId, WindowState>();
  private maximized = new Set<WindowId>();
  // Remember user placements as fractions so a temporary small viewport
  // doesn't permanently clamp the restored layout.
  private placements = new Map<WindowId, Rect>();
  private center?: Point;

  raise(id: WindowId) {
    this.order = [...this.order.filter(item => item !== id), id];
    this.states.set(id, "open");
  }

  hide(id: WindowId, state: "closed" | "minimized") {
    this.states.set(id, state);
  }

  toggleMaximize(id: WindowId) {
    this.raise(id);
    if (!this.maximized.delete(id)) this.maximized.add(id);
  }

  placeWindow(id: WindowId, rect: Rect, area: Size) {
    this.placements.set(id, {
      x: rect.x / area.width, y: rect.y / area.height,
      width: rect.width / area.width, height: rect.height / area.height,
    });
  }

  placeCircle(center: Point, area: Size) {
    this.center = { x: center.x / area.width, y: center.y / area.height };
  }

  snapshot(area: Size, taskbarHeight: number): DesktopSnapshot {
    const layout = initialLayout(area);
    const { width, height } = area;
    const center = this.center
      ? { x: this.center.x * width, y: this.center.y * height }
      : layout.circle;

    const windows = this.order.map((id): WindowSnapshot => {
      const placement = this.placements.get(id);
      const maximized = this.maximized.has(id);
      const rect = placement ? {
        x: placement.x * width, y: placement.y * height,
        width: placement.width * width, height: placement.height * height,
      } : layout[id];
      return {
        id, maximized, state: this.states.get(id) ?? "open",
        bounds: maximized ? { x: 0, y: 0, ...area } : roundedBounds(rect, area),
      };
    });

    return {
      workArea: { ...area },
      taskbar: { x: 0, y: height, width, height: taskbarHeight },
      windows,
      circle: fitCircle(center, layout.circle.radius, area),
    };
  }
}
