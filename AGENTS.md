# OctoDesk Development Instructions

## Project

OctoDesk is a lightweight interactive desktop octopus
for Windows 10 and Windows 11.

## Technology Stack

- Tauri v2
- Rust stable
- TypeScript strict mode
- HTML5 Canvas
- Vite
- Vitest
- Windows APIs

## Architecture

- Rust handles operating system integration.
- TypeScript handles physics, animation and behavior.
- Canvas handles creature rendering.
- Keep operating system APIs separate from simulation logic.
- Define typed data contracts between Rust and TypeScript.
- Keep the physics engine independent of the creature renderer.
- Maintain a browser-based mock playground.

## Development Rules

- Implement one requested feature at a time.
- Preserve existing working features and animations.
- Inspect relevant files before editing.
- Avoid unrelated refactoring.
- Prefer small and maintainable modules.
- Do not introduce paid dependencies.
- Do not add external AI APIs.
- Do not commit generated build directories.
- Keep dependency lockfiles committed.

## Privacy

- Process screen pixels locally in memory.
- Never save screenshots to disk.
- Never upload captured content.
- Do not collect typed text or keyboard history.
- Register only explicitly configured global shortcuts.
- Do not add telemetry or analytics.
- Do not introduce runtime network requests.
- Make screen analysis optional and user-controlled.

## Performance Targets

- Active rendering up to 60 FPS.
- Sleeping rendering up to 15 FPS.
- Window scanning at 12–15 Hz.
- Local patch analysis at 5–8 Hz.
- Pause unnecessary work when hidden.
- Target CPU usage below 5 percent.
- Target total application memory below 120 MB.
- Measure performance before claiming these targets.

## Testing

- Add unit tests for pure calculations.
- Test coordinate conversion and DPI scaling.
- Test window occlusion and Z-order.
- Test tentacle constraints.
- Test edge detection with synthetic fixtures.
- Run available frontend and Rust checks.
- Report checks that could not be executed.

## Git Workflow

- Use one branch per feature.
- Follow Conventional Commits.
- Never force push.
- Do not publish releases without explicit instructions.
- Do not merge pull requests without explicit instructions.

## Completion Report

Summarize:

1. Features implemented.
2. Files changed.
3. Tests executed.
4. Remaining limitations.
5. Manual verification steps.