import type { DesktopGeometry } from "../desktopGeometry";
import type { Roamer } from "../simulation/roaming";
import type { Point } from "../simulation/geometry";
import type { OctopusPose } from "../simulation/octopus";
import { gravity, jumpArc, type Kind } from "../simulation/navigation";

const colors: Record<Kind, string> = {
  free: "#bbafff", ui: "#92ef86",
  boundary: "#92cfff", taskbar: "#92cfff", window: "#31ebda", title: "#31ebda",
  chat: "#ffa4de", scrollbar: "#ffb084", text: "#ffdb75", foothold: "#ffdb75",
};

export function anchors(pose: OctopusPose): Point[] {
  return pose.arms.filter(arm => arm.grip || arm.stroke.anchor).map(arm => arm.joints[arm.joints.length - 1]);
}

export function debugScene(ai: Roamer, grips: Point[], terrain?: string, rates?:{scan:number;ui:number;capture:number}) {
  const objects = new Map(ai.graph.tracks.flatMap(t=>t.object ? [[t.object.id,t.object] as const] : []));
  return {
    performance:undefined as string|undefined, native:undefined as DesktopGeometry["timings"],
    physics:ai.physicalState, release:ai.physics.lastRelease, rates,
    objects:[...objects.values()].map(({id,source,bounds,role,contour,confidence,velocity,visible})=>
      ({id,source,bounds,role,contour,confidence,velocity,visible})),
    holds:ai.physics.holds.map(({arm,grip,anchor,force,limit,confidence,tension})=>
      ({arm,id:grip.windowId,anchor,force,confidence,load:tension/limit})),
    catching:ai.physics.probe?.point,
    area: ai.graph.area, radius: ai.graph.radius, state: ai.state, activity: ai.activity, terrain,
    needs: ai.mind.needs, position: ai.position, grips,
    velocity: ai.velocity, mode: ai.path[0]?.via ?? (ai.side ? "surface" : "free"),
    destination: ai.exploration.category, cells: ai.exploration.cells, displays: ai.graph.displays,
    arms: ai.pet.pose.arms.map(({joints, stroke}) => ({
      joints, candidate: !stroke.anchor ? stroke.candidate : undefined, force: stroke.force, state: stroke.state,
    })),
    path: ai.path.map(({ x, y, via }) => ({ x, y, via })),
    surfaces: ai.graph.tracks.map(({ start, end, kind }) => ({ start, end, kind })),
  };
}
export type DebugScene = ReturnType<typeof debugScene>;

export function drawDebug(ctx: CanvasRenderingContext2D, scene: DebugScene, width: number, height: number,
  map = false, nearby=false, labels=true) {
  const { radius, position, surfaces, grips, path } = scene;
  const area = nearby ? {x:position.x-radius*10,y:position.y-radius*6,width:radius*20,height:radius*12} : scene.area;
  const scale = Math.min(width / area.width, height / area.height);
  ctx.save();
  ctx.translate((width-area.width*scale)/2, (height-area.height*scale)/2);
  ctx.scale(scale, scale);
  ctx.translate(-area.x, -area.y);
  ctx.lineWidth = 2 / scale;
  ctx.strokeStyle = "#727bb8";
  for (const screen of scene.displays) ctx.strokeRect(screen.x,screen.y,screen.width,screen.height);
  for (const cell of scene.cells) {
    ctx.fillStyle = "#ff7752";
    ctx.globalAlpha = cell.heat * .33;
    ctx.fillRect(cell.x, cell.y, cell.width, cell.height);
  }
  ctx.globalAlpha = .8;
  for (const { start, end, kind } of surfaces) {
    ctx.strokeStyle = colors[kind];
    ctx.beginPath();
    ctx.moveTo(start.x, start.y);
    ctx.lineTo(end.x, end.y);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  let from = position;
  ctx.beginPath();
  ctx.moveTo(from.x, from.y);
  for (const next of path) {
    const arc = next.via === "jump" && jumpArc(from, next, radius, area.y + 1.7 * radius);
    if (arc) {
      for (let j = 1; j <= 16; j++) {
        const t = arc.duration * j / 16;
        ctx.lineTo(from.x + arc.vx*t, from.y + arc.vy*t + gravity(radius)*t*t/2);
      }
    } else ctx.lineTo(next.x, next.y);
    from = next;
  }
  ctx.strokeStyle = "#342646";
  ctx.lineWidth = 4/scale;
  ctx.stroke();
  ctx.setLineDash([6/scale, 4/scale]);
  ctx.strokeStyle = "#ffcf62";
  ctx.lineWidth = 2/scale;
  ctx.stroke();
  ctx.setLineDash([]);
  function pin({ x, y }: Point, color: string, size: number) {
    ctx.beginPath();
    ctx.arc(x, y, size / scale, 0, Math.PI*2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.strokeStyle = "#17122a";
    ctx.stroke();
  }
  if (path.length) pin(from, "#ffcf62", 7);
  if (map) pin(position, "#c99aff", 7);
  function vector(p: Point, delta: Point, factor: number, color: string) {
    ctx.strokeStyle = color;
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    ctx.lineTo(p.x + delta.x*factor, p.y + delta.y*factor);
    ctx.stroke();
  }
  for (const {joints, candidate, force} of scene.arms) {
    ctx.strokeStyle = "#b699ff";
    ctx.beginPath();
    for (const point of joints) ctx.lineTo(point.x, point.y);
    ctx.stroke();
    if (candidate) pin(candidate, "#ff964d", 3);
    if (force.x || force.y) vector(joints[0], force, .043, "#ff567d");
  }
  vector(position, scene.velocity, .38, "#6cbaff");
  for (const point of grips) pin(point, "#aaffde", 4);
  ctx.lineWidth=1/scale;
  ctx.font=(11/scale)+"px Consolas, monospace";
  const occupied=new Set<string>();
  for (const o of scene.objects) {
    const {x,y,width:w,height:h}=o.bounds;
    if (x+w<area.x || y+h<area.y || x>area.x+area.width || y>area.y+area.height) continue;
    const color=o.source==="vision"?"#fd99ed":o.source==="window"?"#31ebda":"#92ef86";
    ctx.globalAlpha=o.visible?.85:.38;
    ctx.strokeStyle=color;
    ctx.strokeRect(x,y,w,h);
    if (o.contour?.length) {
      ctx.beginPath();
      for (const [a,b] of o.contour) ctx.lineTo(a,b);
      ctx.closePath();
      ctx.stroke();
    }
    vector({x:x+w/2,y:y+h/2},o.velocity,.24,"#7fc7ff");
    const bin=Math.floor(x*scale/110)+"/"+Math.floor(y*scale/14);
    if (!labels || occupied.has(bin)) continue;
    occupied.add(bin);
    const label=o.id+" "+o.role+" "+Math.round(o.confidence*100)+"%";
    ctx.fillStyle="#111528";
    ctx.fillRect(x,y-14/scale,ctx.measureText(label).width+4/scale,14/scale);
    ctx.fillStyle=color;
    ctx.fillText(label,x+2/scale,y-3/scale);
  }
  ctx.globalAlpha=1;
  ctx.lineWidth=2/scale;
  if (scene.catching) pin(scene.catching,"#ff964d",5);
  for (const hold of scene.holds) {
    pin(hold.anchor,"#aaffde",5);
    vector(scene.arms[hold.arm].joints[0],hold.force,.04,hold.load>.75?"#ff3956":"#ff90b5");
  }
  const bottom={x:position.x,y:position.y+24/scale};
  vector(position,{x:0,y:24/scale},1,"#f5f4ff");
  for (const sign of [-1,1]) vector(bottom,{x:sign*4/scale,y:-6/scale},1,"#f5f4ff");
  ctx.restore();
}

export function updateStats(panel: HTMLElement, scene: DebugScene) {
  const last = scene.path[scene.path.length - 1];
  const destination = last ? Math.round(last.x) + ", " + Math.round(last.y) : "—";
  const lines = [
    scene.state.toUpperCase() + "  /  " + scene.activity,
    "Physics  " + scene.physics,
    scene.mode + "  /  " + Math.round(Math.hypot(scene.velocity.x,scene.velocity.y)) + " px/s",
    "Target " + destination + (last && scene.destination ? "  " + scene.destination : ""),
    "Grips " + scene.grips.length + "   Pulling " + scene.arms.filter(a=>a.state==="pulling").length,
  ];
  if (scene.terrain) lines.push(scene.terrain);
  if (scene.rates) {
    const {scan,ui,capture}=scene.rates;
    lines.push("Hz  scan "+scan+"  UIA "+ui+"  visual "+capture);
  }
  if (scene.release) lines.push("Last loss  "+scene.release);
  for (const hold of scene.holds) lines.push("Arm "+(hold.arm+1)+"  "+hold.id+
    "  load "+Math.round(hold.load*100)+"%  "+Math.round(hold.confidence*100)+"% conf");
  for (const [label, value] of Object.entries(scene.needs)) {
    const bars = Math.round(10 * value);
    lines.push(label.padEnd(12) + "▰".repeat(bars) + "▱".repeat(10-bars) + String(Math.round(100*value)).padStart(4));
  }
  panel.textContent = lines.join("\n");
}
