# OctoDesk Mock Playground

The playground simulates a Windows desktop in a browser or in the existing Tauri v2 shell. It uses strict TypeScript, HTML controls, and two Canvas layers. All windows, artwork, weather, tray indicators, and sample content are local fixtures. The playground has no screen capture, native window scanning, or creature physics.

## Run locally

Install the locked dependencies with `npm ci`. Use a Node.js version supported by the project's Vite installation.

- Run `npm run dev` and open [localhost:1420](http://localhost:1420/) in a browser.
- For the Windows shell, stop the browser dev server first, then run `npm run tauri dev`. Tauri starts Vite on the same port. This path also requires Rust and the Windows Tauri development prerequisites.

## Try the playground

1. Drag a window by its title bar. Resize it from any edge or corner.
2. Overlap two windows and enable **Show edges**. The covered parts of the lower window's border should disappear. Click an exposed area of that window to bring it to the front.
3. Double-click a title bar to maximize or restore. Minimize or close a window and select its taskbar icon to bring it back.
4. Drag the purple test circle across the windows and toward the taskbar. It stays in the desktop work area. Focus the circle and use the arrow keys to move it in small steps. Hold Shift for larger steps.
5. Change the viewport size and browser zoom, then select **Reset layout** to restore the initial arrangement.

## Implementation

- `src/simulation/` holds the typed snapshots, mock state, coordinate conversions, drag constraints, and visible-edge calculations. Coordinates are CSS pixels measured from the top left of the work area. The window array is ordered from back to front.
- `src/view/` positions the HTML windows, paints the static landscape, and draws the circle and optional edge overlay. Canvas backing sizes account for the display pixel ratio.
- `src/main.ts` connects browser input and viewport changes to the model and renderer.

## Checks

- `npm test` runs Vitest with synthetic geometry and occlusion fixtures.
- `npm run build` type-checks the frontend and builds it into `dist/`.
- `cargo test --locked --manifest-path src-tauri/Cargo.toml` runs Rust tests.
- `npm run tauri build` builds the frontend, native executable, and configured installers.
