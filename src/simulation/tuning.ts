// Distances and forces scale with body radius. Durations are seconds.
export const tuning = {
  weights: { free: 50, ui: 30, edge: 15, cursor: 5 },
  pullStrength: 88,
  damping: 4.4,
  maxAcceleration: 38,
  cruiseSpeed: 5.8,
  reach: 1.13,
  maxStretch: 1.2,
  strokeSeconds: .78,
  workingArms: 5,
  sidewaysPull: .34,
  tipLag: .32,
  curl: .88,
  curiosity: .78,
  restScale: .85,
  memorySeconds: 52,
  cursorCooldown: 24,
  pauseScale: .72,
  missingGrace: .48,
  gripStrength: 1,
  breakSpeed: 16, // radii per second
  mass: 1,
  airDrag: .55,
  terminalSpeed: 24,
  catchDelay: .11,
  adhesion: .86,
};
export type Destination = keyof typeof tuning.weights;
