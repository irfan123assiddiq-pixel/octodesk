import type { Size } from "../simulation/geometry";

// A fixed seed keeps the same landscape when redrawing at a different DPI.
// The wallpaper has its own canvas and only repaints on viewport changes.
export function drawWallpaper(ctx: CanvasRenderingContext2D, { width: w, height: h }: Size) {
  let seed = 731;
  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  }

  const unit = Math.max(.35, Math.min(w / 1120, h / 760));
  const horizon = h * .737;
  const sun = w * .732;
  const sunY = h * .661;
  const sky = ctx.createLinearGradient(0, 0, 0, horizon);
  sky.addColorStop(0, "#41479b");
  sky.addColorStop(.36, "#8075ce");
  sky.addColorStop(.64, "#d093ce");
  sky.addColorStop(.85, "#ffb4ac");
  sky.addColorStop(1, "#ffdfae");
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, w, h);

  function disk(x: number, y: number, r: number) {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, 2 * Math.PI);
    ctx.fill();
  }

  for (let i = 0; i < 215; i++) {
    const x = random() * w;
    const y = random() ** 1.5 * h * .46;
    const r = (.35 + random()) * Math.max(.75, unit);
    ctx.fillStyle = `rgba(255, 244, 246, ${.25 + random() * .6})`;
    disk(x, y, r);
    if (i % 13 === 0) {
      ctx.fillRect(x - .4, y - 3 * r, .8, 6 * r);
      ctx.fillRect(x - 2.4 * r, y - .4, 4.8 * r, .8);
    }
  }

  const glow = ctx.createRadialGradient(sun, sunY, 0, sun, sunY, h * .46);
  glow.addColorStop(0, "#fff9b7");
  glow.addColorStop(.28, "#ffce9577");
  glow.addColorStop(1, "#ffbb9600");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, w, horizon);
  ctx.fillStyle = "#fff5cb";
  disk(sun, sunY, unit * 35);

  // Wind-swept clouds with a narrow band of light on their upper edges.
  const cloud = new Path2D("M0 24Q19 19 46 20Q68 8 90 13Q132 -9 187 9Q215 10 238 18L330 26L175 23L241 30L51 26Z");
  for (const [x, y, scale] of [
    [-.07, .32, 1.1], [.15, .36, 1.5], [.49, .4, .65], [.82, .06, 1.2],
    [.88, .36, 1.6], [-.12, .47, 2.1], [.54, .54, 1.4], [.79, .51, 1.8],
  ]) {
    ctx.save();
    ctx.translate(x * w, y * h);
    ctx.scale(unit * scale, unit * scale);
    ctx.fillStyle = "#ffddc346";
    ctx.fill(cloud);
    ctx.translate(0, 2);
    ctx.fillStyle = "#f4a8c544";
    ctx.fill(cloud);
    ctx.restore();
  }

  const lake = ctx.createLinearGradient(0, horizon, 0, h);
  lake.addColorStop(0, "#e4a8d3");
  lake.addColorStop(.35, "#a78eda");
  lake.addColorStop(1, "#4a5aa5");
  ctx.fillStyle = lake;
  ctx.fillRect(0, horizon, w, h - horizon);
  const light = ctx.createLinearGradient(sun - .23 * w, 0, sun + .23 * w, 0);
  light.addColorStop(0, "#ffb6a100");
  light.addColorStop(.5, "#ffcf98e3");
  light.addColorStop(1, "#ffb6a100");
  ctx.fillStyle = light;
  ctx.fillRect(0, horizon, w, h - horizon);

  for (let i = 0; i < 580; i++) {
    const distance = random();
    const y = horizon + distance * (h - horizon);
    const reflection = i % 3 === 0;
    const x = reflection ? sun + (random() - .5) * (83 + distance * 77) * unit : random() * w;
    const width = (random() * 55 + 2) * unit;
    ctx.fillStyle = reflection ? "#fff2bd9c" : i % 2 ? "#ffdfdc54" : "#684ba93b";
    ctx.fillRect(x - width / 2, y, width, (.6 + random() * 1.4) * unit);
  }

  function pine(x: number, y: number, height: number) {
    const top = y - height;
    ctx.fillRect(x - height * .008, top + .42 * height, height * .016, .59 * height);
    ctx.beginPath();
    for (const direction of [-1, 1]) {
      ctx.moveTo(x, top);
      for (let i = 1; i <= 13; i++) {
        const dy = i * height / 15;
        const dx = direction * (.12 + random() * .11) * dy;
        ctx.lineTo(x + dx, top + dy);
        ctx.lineTo(x + dx * .66, top + dy * .96);
        ctx.lineTo(x + dx * .91, top + dy * 1.035);
        ctx.lineTo(x + dx * .28, top + dy * .975);
      }
      ctx.lineTo(x, y);
    }
    ctx.fill();
  }

  // Each ridge is a polyline of fractional desktop coordinates. The shorter
  // foreground ridges end at the water, leaving a channel for the reflection.
  function ridge(color: string, points: number[][], roughness: number, trees = 0) {
    ctx.fillStyle = color;
    const floor = points[points.length - 1][1] * h;
    ctx.beginPath();
    ctx.moveTo(points[0][0] * w, floor);
    const forest: number[][] = [];
    for (let i = 1; i < points.length; i++) {
      const [x0, y0] = points[i - 1];
      const [x1, y1] = points[i];
      const steps = Math.ceil(Math.abs(x1 - x0) * w / (2 * unit));
      for (let j = 0; j < steps; j++) {
        const t = j / steps;
        const x = (x0 + (x1 - x0) * t) * w;
        const noise = Math.sin(x * .045) + Math.cos(x * .086) * .4 + random();
        const y = Math.min(floor, (y0 + (y1 - y0) * t) * h + noise * roughness * unit);
        ctx.lineTo(x, y);
        if (trees && random() < .6) {
          forest.push([x, y, Math.min(trees * unit, floor - y) * (.25 + random())]);
        }
      }
    }
    ctx.lineTo(points[points.length - 1][0] * w, floor);
    ctx.fill();
    for (const [x, y, height] of forest) {
      if (height > 0) pine(x, y + 2, height);
    }
  }

  ridge("#ae82bc", [[0,.48],[.4,.52],[.52,.62],[.61,.57],[.7,.694],[.74,.7],[.88,.58],[1,.51],[1,.737]], 5);
  ridge("#796bb2", [[0,.54],[.09,.47],[.36,.68],[.54,.61],[.64,.67],[.7,.712],[.8,.676],[.88,.61],[.93,.64],[1,.52],[1,.737]], 4);
  ridge("#514f99", [[0,.53],[.11,.6],[.24,.55],[.45,.69],[.62,.694],[.73,.737]], 3, 10);
  ridge("#50498d", [[1,.59],[.9,.635],[.84,.698],[.78,.718],[.746,.737]], 3, 10);
  ridge("#363777", [[0,.48],[.09,.58],[.23,.68],[.37,.715],[.5,.74],[.66,.77]], 3, 24);
  ridge("#343673", [[1,.59],[.94,.66],[.88,.73],[.8,.766]], 3, 27);
  ridge("#222960", [[0,.64],[.1,.69],[.19,.78],[.38,.835]], 4, 49);
  ridge("#222554", [[1,.68],[.92,.755],[.88,.8],[.828,.831]], 2, 48);
  ridge("#161c47", [[0,.73],[.13,.875],[.26,.93],[.42,1.02]], 4, 99);
  ridge("#161b42", [[1,.79],[.94,.87],[.845,.945],[.75,1.02]], 4, 90);
  for (const [x, height] of [[.015,390],[.049,265],[.098,223],[.16,145],[.965,270],[.915,201],[.996,355]]) {
    pine(x * w, h * 1.02, height * unit);
  }
}
