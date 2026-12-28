import { clamp, type Point } from "./geometry";

function place(point: Point, base: Point, length: number) {
  const dx = point.x - base.x;
  const dy = point.y - base.y;
  const distance = Math.hypot(dx, dy);
  // A fast move can put two consecutive joints in exactly the same place.
  point.x = base.x + (distance > 1e-9 ? dx / distance : 0) * length;
  point.y = base.y + (distance > 1e-9 ? dy / distance : 1) * length;
}

// FABRIK converges slowly near full extension. On the last forward pass,
// intersect the joint's circle with the remaining reach around the anchor.
function keepReachable(joint: Point, base: Point, tip: Point, length: number, remaining: number) {
  const reach = remaining * length;
  if (remaining > 1 && Math.hypot(joint.x - tip.x, joint.y - tip.y) <= reach) return;
  const dx = tip.x - base.x;
  const dy = tip.y - base.y;
  const d = Math.hypot(dx, dy);
  if (d < 1e-9) return;
  const along = clamp((d * d + length * length - reach * reach) / (2 * d), -length, length);
  const side = dx * (joint.y - base.y) < dy * (joint.x - base.x) ? -1 : 1;
  const across = side * Math.sqrt(Math.max(0, length * length - along * along));
  joint.x = base.x + (along * dx - across * dy) / d;
  joint.y = base.y + (along * dy + across * dx) / d;
}

/** Project a proposed pose onto equal-length links. Returns whether the grip held. */
export function solveTentacle(
  joints: Point[], root: Point, length: number, maxStretch: number, tip?: Point,
): boolean {
  const last = joints.length - 1;
  const segment = length / last;
  if (tip) {
    const distance = Math.hypot(tip.x - root.x, tip.y - root.y);
    if (distance > length * maxStretch) {
      tip = undefined;
    } else if (distance >= length) {
      // A taut arm shares tension evenly, including at the stretch limit.
      for (let i = 0; i <= last; i++) {
        joints[i].x = root.x + (tip.x - root.x) * (i / last);
        joints[i].y = root.y + (tip.y - root.y) * (i / last);
      }
      return true;
    }
  }

  const passes = tip ? 5 : 1;
  for (let pass = 1; pass <= passes; pass++) {
    if (tip) {
      Object.assign(joints[last], tip);
      for (let i = last - 1; i > 0; i--) place(joints[i], joints[i + 1], segment);
    }
    Object.assign(joints[0], root);
    for (let i = 1; i <= last; i++) {
      place(joints[i], joints[i - 1], segment);
      if (tip && pass === passes && i < last) {
        keepReachable(joints[i], joints[i - 1], tip, segment, last - i);
      }
    }
  }
  return tip !== undefined;
}
