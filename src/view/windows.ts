import { activeWindow, type DesktopSnapshot, type WindowId } from "../simulation/desktop";
import { handles, type Circle, type Handle, type Rect } from "../simulation/geometry";

interface WindowActions {
  raise(id: WindowId): void;
  minimize(id: WindowId): void;
  maximize(id: WindowId): void;
  close(id: WindowId): void;
  taskbar(id: WindowId): void;
  drag(event: PointerEvent, id: WindowId, handle: Handle | "move"): void;
}

export function mountWindows(actions: WindowActions) {
  const template = document.querySelector<HTMLTemplateElement>("#titlebar")!;
  const nav = document.querySelector("nav")!;
  const titles = { notes: "Notes", code: "ocean.ts", chat: "Chat" };

  for (const id of ["notes", "code", "chat"] as const) {
    const panel = document.getElementById(id)!;
    const header = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
    header.querySelector("h2")!.textContent = titles[id];
    panel.prepend(header);
    panel.addEventListener("pointerdown", event => {
      if (event.isPrimary && event.button === 0) actions.raise(id);
    }, { capture: true });

    for (const action of ["minimize", "maximize", "close"] as const) {
      const button = header.querySelector(`[data-action=${action}]`)!;
      button.addEventListener("click", () => actions[action](id));
    }
    header.addEventListener("pointerdown", event => {
      if (!(event.target as Element).closest("button")) actions.drag(event, id, "move");
    });
    header.addEventListener("dblclick", event => {
      if (!(event.target as Element).closest("button")) actions.maximize(id);
    });

    for (const handle of handles) {
      const grip = document.createElement("div");
      grip.className = `handle ${handle}`;
      grip.addEventListener("pointerdown", event => actions.drag(event, id, handle));
      panel.append(grip);
    }

    const pin = document.createElement("button");
    pin.className = id;
    pin.title = titles[id];
    pin.setAttribute("aria-label", titles[id]);
    pin.append(header.querySelector(".app-icon")!.cloneNode());
    pin.addEventListener("click", () => actions.taskbar(id));
    nav.append(pin);
  }
}

function position(element: HTMLElement, { x, y, width, height }: Rect) {
  element.style.transform = `translate(${x}px, ${y}px)`;
  element.style.width = `${width}px`;
  element.style.height = `${height}px`;
}

export function renderWindows({ windows }: DesktopSnapshot) {
  const active = activeWindow(windows);
  windows.forEach(({ id, state, bounds, maximized }, index) => {
    const panel = document.getElementById(id)!;
    panel.hidden = state !== "open";
    panel.classList.toggle("active", active === id);
    panel.classList.toggle("maximized", maximized);
    panel.style.zIndex = String(index + 1);
    position(panel, bounds);
    const maximize = panel.querySelector<HTMLButtonElement>("[data-action=maximize]")!;
    maximize.title = maximized ? "Restore" : "Maximize";
    maximize.setAttribute("aria-label", maximize.title);
    const pin = document.querySelector(`nav .${id}`)!;
    pin.setAttribute("aria-pressed", String(active === id));
    pin.classList.toggle("closed", state === "closed");
  });
}

export function positionHandle(element: HTMLElement, { x, y, radius }: Circle) {
  position(element, {
    x: x - radius, y: y - radius, width: radius * 2, height: radius * 2,
  });
}
