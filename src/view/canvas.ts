import type { DesktopSnapshot } from "../simulation/desktop";
import type { VisibleEdge } from "../simulation/edges";
import { pixelSize, type Circle, type Size } from "../simulation/geometry";

export function sizeCanvas(ctx: CanvasRenderingContext2D, area: Size, dpi: number) {
  const pixels = pixelSize(area, dpi);
  ctx.canvas.width = pixels.width;
  ctx.canvas.height = pixels.height;
  ctx.setTransform(pixels.width / area.width, 0, 0, pixels.height / area.height, 0, 0);
}

export function drawCircle(
  ctx: CanvasRenderingContext2D, { x, y, radius }: Circle, { shadow = true } = {},
) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(radius / 36, radius / 36);

  function oval(x: number, y: number, rx: number, ry: number, color: string | CanvasGradient) {
    ctx.beginPath();
    ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
  }

  const body = ctx.createRadialGradient(-10, -19, 2, 1, -3, 40);
  body.addColorStop(0, "#e5ceff");
  body.addColorStop(.46, "#be94ff");
  body.addColorStop(.89, "#8854f6");
  body.addColorStop(1, "#b08aff");
  if (shadow) {
    ctx.shadowColor = "#45269199";
    ctx.shadowBlur = 15 * window.devicePixelRatio;
    ctx.shadowOffsetY = 6 * window.devicePixelRatio;
  }
  oval(0, 0, 35, 35, body);
  ctx.shadowColor = "transparent";
  ctx.strokeStyle = "#fffaff";
  ctx.lineWidth = 2.6;
  ctx.stroke();

  for (const sign of [-1, 1]) {
    oval(11 * sign, 0, 3.7, 5.5, "#261750");
    oval(11 * sign - 1, -2, 1.2, 1.4, "white");
    oval(19 * sign, 7, 5.1, 3, "#ffaada");
  }
  ctx.strokeStyle = "#301854";
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.arc(0, 5, 5.4, .35, Math.PI - .35);
  ctx.stroke();
  ctx.rotate(-.63);
  oval(0, -26, 7, 2.7, "#ffffffbb");
  oval(11, -24, 2, 2, "#ffffff99");
  ctx.restore();
}

function drawHint(ctx: CanvasRenderingContext2D, { circle, windows }: DesktopSnapshot) {
  const chat = windows.find(win => win.id === "chat")!.bounds;
  const gap = chat.x - circle.x - circle.radius;
  if (gap < 44 || circle.y < 78) return;

  ctx.save();
  ctx.translate(circle.x + circle.radius + 10, circle.y - 4);
  ctx.strokeStyle = ctx.fillStyle = "white";
  ctx.shadowColor = "#3d328e88";
  ctx.shadowBlur = 4;
  ctx.lineWidth = 2.4;
  ctx.lineCap = ctx.lineJoin = "round";
  if (gap < 114) {
    ctx.scale(.78, .78);
    ctx.stroke(new Path2D("M5 -56Q34 -21 0 -3M6 -15L0 -3L13 -1"));
    ctx.translate(-25, -68);
  } else {
    const scale = Math.min(1, (gap - 18) / 124);
    ctx.scale(scale, scale);
    ctx.stroke(new Path2D("M62 -30Q51 -2 1 0M12 -9L1 0L14 6"));
    ctx.translate(70, -42);
  }
  ctx.rotate(-.09);
  ctx.textAlign = "center";
  ctx.font = 'bold 20px "Segoe Print", "Comic Sans MS", cursive';
  ctx.fillText("Drag me!", 0, 0);
  ctx.restore();
}

export function drawOverlay(
  ctx: CanvasRenderingContext2D, snapshot: DesktopSnapshot, edges: readonly VisibleEdge[], hint: boolean,
  testCircle: boolean,
) {
  ctx.clearRect(0, 0, snapshot.workArea.width, snapshot.workArea.height);
  if (edges.length) {
    ctx.save();
    ctx.lineWidth = 3;
    ctx.strokeStyle = "#34ffe3";
    ctx.shadowColor = "#004a59";
    ctx.shadowBlur = 5;
    ctx.beginPath();
    for (const { start, end } of edges) {
      ctx.moveTo(start.x, start.y);
      ctx.lineTo(end.x, end.y);
    }
    ctx.stroke();
    ctx.restore();
  }
  if (testCircle) drawCircle(ctx, snapshot.circle);
  if (hint) drawHint(ctx, snapshot);
}
