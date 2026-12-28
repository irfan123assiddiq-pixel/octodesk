import type { OctopusPose } from "../simulation/octopus";

export const GRID = 48;
// Extra transparent space for the arm roots, maximum extension, outline
// and four cells of vertical offset. The mantle keeps its original scale.
export const OVERLAY_GRID = 80;
export const UNIT = 9;
export const palette = [
  "transparent", "#100d24", "#22163f", "#39205d", "#522e83", "#7243ae",
  "#9661d3", "#bb90f4", "#dfc5ff", "#284263", "#3fadb9", "#8cfff1", "#edffcf",
];

// One cell per pixel. The asymmetric ridges and broken highlights wrap
// around the mantle. The bottom rows form the shadow under the hood.
const mantle = [
  ".......11111.......",
  ".....116776511.....",
  "....16788555431....",
  "...1677654565431...",
  "...1755543455541...",
  "..165654434654331..",
  "..165543253455431..",
  ".15654325753454321.",
  ".15544325853444321.",
  ".14543234543344321.",
  ".14432332332334321.",
  ".14323443344323321.",
  "1433466554555643321",
  "1456511112111155421",
  "1562112222222113421",
  "1421222222222221321",
  ".13222223232222231.",
  "..133223432322331..",
  "..145334545433431..",
  ".15443655456534431.",
  ".13355154345155321.",
  "..111.133331.1111..",
  ".......1111........",
];

// One synchronous raster at a time. Public pixels() still returns an
// independent image unless the caller supplies a reusable destination.
const layer = new Uint8Array(40*40);
const path = Array.from({length:64},()=>({x:0,y:0,r:0}));
const rows = mantle.map(row=>Uint8Array.from(row, c=>c==="." ? 0 : Number(c)));

export function pixels(pose: OctopusPose, side = GRID, out = new Uint8Array(side*side), offset?: {x:number;y:number}): Uint8Array {
  out.fill(0);
  layer.fill(0);
  const { body, animation: { motion, beat, rotation } } = pose;
  const cx = side / 2 + (offset?.x ?? 0);
  const cy = side / 2 - 4 + (offset?.y ?? 0);
  function dot(x: number, y: number, color: number) {
    if (x >= 0 && x < side && y >= 0 && y < side) out[y * side + x] = color;
  }
  // Stamp overlapping, stepped cross sections along all fifteen links.
  for (const arm of pose.arms) {
    const { joints } = arm;
    let count = 0;
    for (let i = 1; i < joints.length; i++) {
      const a = joints[i - 1], b = joints[i];
      const scale = UNIT / body.radius;
      const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) * scale));
      for (let j = 1; j <= steps; j++) {
        const t = j / steps;
        const p = path[count] ??= {x:0,y:0,r:0};
        count++;
        p.x = cx + Math.round((a.x - body.x + (b.x - a.x) * t) * scale);
        p.y = cy + Math.round((a.y - body.y + (b.y - a.y) * t) * scale);
        p.r = i < 6 ? 2 : i < 12 ? 1 : 0;
      }
    }
    for (let border=1; border>=0; border--) {
      for (let i=0;i<count;i++) {
        const {x,y,r}=path[i];
        const size = r + border;
        for (let dy = -size; dy <= size; dy++) {
          for (let dx = -size; dx <= size; dx++) {
            if (dx * dx + dy * dy > size * (size + 1)) continue;
            dot(x + dx, y + dy, border ? 1 : r === 0 ? 6 : dy < 0 ? 5 : dy === 0 ? 4 : 3);
          }
        }
      }
    }
    for (let i = 6; i < count - 2; i += 4) {
      dot(path[i].x, path[i].y, 7);
    }
    const end = path[count - 1];
    if (arm.grip || arm.stroke.anchor) dot(end.x, end.y, 12);
  }

  const phase = beat % 10;
  const angle = rotation*Math.PI/2, c = Math.cos(angle), s = Math.sin(angle);
  const asleep = motion === "sleep";
  const alarm = motion === "startle";
  const stretch = motion === "jump" ? 2 : motion === "fall" ? 1 :
    motion === "land" ? (phase < 4 ? -4 : -1) : asleep ? -3 :
    motion === "wake" ? Math.min(2, phase - 3) : alarm ? 2 : Math.round(pose.breath);
  const facing = motion === "walk left" ? -1 : motion === "walk right" ? 1 : 0;
  const lean = Math.round(pose.tilt * 9 + facing*.45);
  const bob = alarm ? -(phase % 2) : Math.round(pose.compression);

  function mark(x: number, y: number, color: number) {
    x += Math.round(lean * (8 - y) / 16);
    y += bob;
    layer[(20+y)*40+20+x] = color;
  }
  const height = mantle.length + stretch - Math.round(pose.compression*2);
  for (let y = 0; y < height; y++) {
    const row = rows[Math.floor(y * mantle.length / height)];
    const width = row.length + 2*Math.round(pose.compression * Math.sin(Math.PI*y/height));
    for (let x = 0; x < width; x++) {
      const pixel = row[Math.floor((x+.5)*row.length/width)];
      if (pixel) mark(x - (width-1)/2, y - height + 9, pixel);
    }
  }
  const closed = asleep || (motion === "blink" ? phase < 3 : pose.openness < .46)
    || (motion === "wake" && phase < 3);
  const scanning = motion === "look" && Math.hypot(pose.gaze.x,pose.gaze.y) < .35;
  const eyeY = 1 - Math.round(stretch * .35);
  for (const sign of [-1, 1]) {
    const x = sign * 4;
    for (let d = -2; d <= 2; d++) {
      mark(x + d, eyeY, 1);
      if (!closed) mark(x + d, eyeY + 1, 9);
    }
    if (!closed) {
      const tracking = sign > 0 ? pose.eyeLag : pose.gaze.x;
      const localX = tracking*c + pose.gaze.y*s;
      const localY = pose.gaze.y*c - tracking*s;
      const pupil = x + (scanning ? (beat % 16 < 8 ? -1 : 1) : Math.round(localX + facing*.18));
      const y = eyeY + (localY > .55 ? 1 : localY < -.55 ? -1 : 0);
      mark(pupil - 1, y, 10);
      mark(pupil + 1, y, 10);
      mark(pupil, y, alarm ? 12 : 11);
      mark(pupil, y + 1, 10);
      if (alarm) mark(pupil, y - 1, 12);
    } else mark(x + sign * 2, eyeY - 1, 1);
  }
  if (motion === "wake" || motion === "startle") mark(0, -6, 11);
  // Inverse nearest-neighbor sampling of just the mantle avoids holes at
  // fractional orientations. Each arm is already drawn from world joints.
  for (let y=-20;y<=20;y++) for (let x=-20;x<=20;x++) {
    const u = Math.round(c*x+s*y)+20, v = Math.round(c*y-s*x)+20;
    if (u<0 || v<0 || u>=40 || v>=40) continue;
    const color = layer[v*40+u];
    if (color) dot(cx+x,cy+y,color);
  }
  return out;
}

let buffer: HTMLCanvasElement | undefined;
let frame: ImageData | undefined;
let packed: Uint32Array;
let indices = new Uint8Array(0);
const colors = new Uint32Array(palette.length);
const bytes = new Uint8Array(colors.buffer);
for (let i=1;i<palette.length;i++) {
  const rgb = parseInt(palette[i].slice(1),16);
  bytes.set([rgb>>16,(rgb>>8)&255,rgb&255,255],4*i);
}

export function drawOctopus(ctx: CanvasRenderingContext2D, pose: OctopusPose, side = GRID, force=true, onUpload?:()=>void, offset?: {x:number;y:number}) {
  buffer ??= document.createElement("canvas");
  const low = buffer.getContext("2d")!;
  if (frame?.width !== side) {
    buffer.width = buffer.height = side;
    frame = low.createImageData(side,side);
    packed = new Uint32Array(frame.data.buffer);
    indices = new Uint8Array(side*side);
    force=true;
  }
  const data = pixels(pose, side, indices, offset);
  let changed=force;
  for (let i = 0; i < data.length; i++) {
    const color = colors[data[i]];
    if (packed[i]!==color) {
      changed=true;
      packed[i]=color;
    }
  }
  if (!changed) return data;
  low.putImageData(frame,0,0);
  ctx.save();
  ctx.resetTransform();
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  ctx.drawImage(buffer, 0, 0, ctx.canvas.width, ctx.canvas.height);
  onUpload?.();
  ctx.restore();
  return data;
}
