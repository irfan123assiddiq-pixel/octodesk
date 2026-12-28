import type { DesktopSnapshot } from "../simulation/desktop";
import { visibleEdges } from "../simulation/edges";
import { gripSurfaces } from "../simulation/grip";
import { boundaries, segment, type Kind, type Track } from "../simulation/navigation";

// Read geometry of the playground's own layout. No DOM content is sent to Rust.
export function mockTerrain(desktop: HTMLElement, snapshot: DesktopSnapshot): Track[] {
  const area = { x: 0, y: 0, ...snapshot.workArea };
  const tracks: Track[] = boundaries(area, "taskbar");
  for (const edge of gripSurfaces(snapshot.windows)) tracks.push({ ...edge, kind: "window" });
  const { left, top } = desktop.getBoundingClientRect();
  const open = snapshot.windows.filter(w => w.state === "open");
  open.forEach(({ id }, index) => {
    const panel = document.getElementById(id)!;
    const above = open.slice(index + 1);
    const content = panel.querySelector<HTMLElement>(".paper, pre, .messages")!;
    const clip = content.getBoundingClientRect();
    let serial = 0;

    function add(kind: Kind, rect: DOMRect, vertical = false) {
      const key = id + "/" + kind + serial++;
      const x = Math.round(Math.max(clip.left, rect.left) - left);
      const end = Math.round(Math.min(clip.right, rect.right) - left);
      const y = Math.round(rect.bottom - top);
      if (kind !== "title" && (rect.bottom < clip.top || rect.bottom > clip.bottom)) return;
      if (end <= x) return;
      const bounds = vertical
        ? { x: end - 2, y: Math.round(clip.top - top), width: 1, height: Math.round(clip.height) }
        : { x, y, width: end - x, height: 1 };
      const side = vertical ? "left" : "top";
      // Reuse the same occlusion rules as real window borders.
      const edges = visibleEdges([{ id: key, state: "open", bounds }, ...above]);
      for (const edge of edges) {
        if (edge.windowId === key && edge.side === side) {
          tracks.push({...segment(kind, key, side, edge.start, edge.end), origin:bounds});
        }
      }
    }

    add("title", panel.querySelector("header")!.getBoundingClientRect());
    if (content.scrollHeight > content.clientHeight) add("scrollbar", clip, true);
    for (const element of content.querySelectorAll(".messages p, code > span, .paper p, .checklist span")) {
      if (id === "chat") add("chat", element.getBoundingClientRect());
      else {
        const range = document.createRange();
        range.selectNodeContents(element);
        for (const line of range.getClientRects()) add("text", line);
      }
    }
  });
  return tracks;
}
