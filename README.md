# OctoDesk

Inky is a violet pixel-art octopus that explores a desktop, takes breaks and occasionally investigates the pointer. Roaming starts automatically in both the browser Mock Playground and the transparent Windows overlay. On Windows, UI Automation geometry starts enabled. Debugging and pixel analysis start disabled. Inky can roam with both terrain sources switched off.

## Run locally

Install dependencies with `npm ci` using a Node.js version supported by the project's Vite installation.

- Run `npm run dev` and open [the playground](http://localhost:1420/) in a browser. Leave the pointer still for a few seconds to see Inky reach out and pull toward the first destination.
- For Windows **Desktop Mode**, stop the standalone Vite server and run `npm run tauri dev`. Tauri starts Vite on the same port. This requires Rust and the Windows Tauri development prerequisites. The packaged Windows app also starts directly in Desktop Mode.
- If PowerShell blocks `npm.ps1`, use `npm.cmd` in place of `npm`.

## Desktop and Playground modes

Desktop Mode shows only Inky on the real Windows desktop. Right-click the notification area icon to control the app. **Reset Position** returns Inky to the taskbar on the current monitor. **Ctrl+Shift+O** hides and pauses the active mode. Use **Show** and **Resume** to return. Use **Quit** to exit.

Choose **Playground Mode** to open the mock desktop. This suspends the overlay, real window scanning and any optional analysis. **Reset Position** now resets the mock layout. Close the playground or choose **Desktop Mode** to go back. Switching modes retains the visibility and pause settings. The browser version works independently of the tray.

If the sprite becomes unresponsive, select **Desktop Mode** while already in Desktop Mode to reload its renderer. A stale sprite mask expires after two seconds. If enumeration fails, the planner uses the monitor work-area boundaries. If valid overlay and monitor geometry stops arriving, autonomous moves stop until fresh data is available.

## Roaming

The playground uses simulated windows, title bars, text lines, chat bubbles, scrollable regions, taskbar and desktop boundaries. Moving, overlapping or scrolling a window updates the available grips. Desktop Mode uses physical desktop coordinates. Inky can cross blank areas, application content and window boundaries. Adjacent monitors are connected at their shared edges. Inky avoids gaps in offset layouts. Drag Inky to reach isolated displays or displays that touch only at a corner.

Inky starts with a short pull along the dock when one is detected. Each arm can plant, shorten, pull and release. Deliberate travel through open space uses weaker background adhesion. Sustained holds on real objects store local coordinates. As the surface moves, those tips follow it and spring forces pull the body along. A failing arm unloads onto the others. The last failed hold suppresses background adhesion and lets gravity act on the existing velocity. An outer arm can catch a passing ledge, or Inky can land on the next exposed platform or monitor floor and recover.

The planner weighs curiosity, energy, boredom, attention, playfulness, fear, fatigue and confidence. Each monitor has a 5 × 4 grid of recent visits. The grid fades over time. Recent destinations and repeated visits to the perimeter make a trip inland more likely. Inky can look at the cursor without approaching it. Pursuits last at most 3.2 seconds before a pause or a fresh decision. After a manual drag, Inky waits briefly before exploring again. The test circle remains manual.

In the playground, open **Preview** and enable **Debug navigation**. On Windows, leave **Roam automatically** on and open **Debug navigation…** from the tray. This separate view uses the running overlay's actual desktop geometry. Select **Follow Inky up close** and **IDs and confidence** to see individual lines, control types and outlines. Close the map to stop debug frames. The map clears when roaming stops.

Green boxes are UI Automation detections, pink outlines are local visual detections, and turquoise marks windows. Dim boxes are temporarily missed observations. The gold dashed route, orange candidate holds, mint anchors, violet arms, pink forces, blue velocity vectors and white gravity arrow show how the motion is generated. The readout includes the behavior, physics state, arm loads, most recent grip failure, and measured snapshot, UIA batch and visual sample rates. The visual counter includes reanalysis of an unchanged crop.

### Adjusting movement

Edit `src/simulation/tuning.ts` and restart the development app or rebuild the installed app. These values are starting points. In the playground the **Max stretch** control overrides the file setting.

| Setting | Default | Effect |
| --- | --- | --- |
| `weights` | free 50, ui 30, edge 15, cursor 5 | Relative destination weights. Missing categories redistribute their share. Cursor cooldown and perimeter escape also affect actual counts. |
| `workingArms`, `strokeSeconds` | 5, 0.78 | Try 4 and 0.92 for more trailing arms and slower strokes. Each arm varies its timing. |
| `tipLag`, `curl`, `sidewaysPull` | 0.32, 0.88, 0.34 | Try 0.37, 1.05 and 0.4 for more lag, tighter curls and more sideways motion in open space. |
| `reach`, `maxStretch` | 1.13, 1.2 | Increase reach toward 1.2 and stretch to 1.35 for longer holds. Keep stretch between 1 and 1.5 for the padded native grid. |
| `pullStrength`, `damping` | 88, 4.4 | Stronger contractions accelerate the body. More damping shortens the glide between strokes. |
| `cruiseSpeed`, `maxAcceleration` | 5.8, 38 | Crawling limits in body radii per second and per second squared. |
| `curiosity`, `memorySeconds` | 0.78, 52 | Try 0.95 and 75 for stronger novelty seeking and longer spatial memory. |
| `pauseScale`, `restScale`, `cursorCooldown` | 0.72, 0.85, 24 | Try 0.55 and 0.75 for shorter investigations and rests. Raise the cooldown in seconds for fewer cursor visits. |
| `missingGrace`, `catchDelay` | 0.48, 0.11 | Seconds to tolerate missed observations and to wait before an emergency reach. |
| `gripStrength`, `breakSpeed`, `adhesion` | 1, 16, 0.86 | Grip strength multiplier, motion threshold in body radii per second and relative background traction. |
| `mass`, `airDrag`, `terminalSpeed` | 1, 0.55, 24 | Effective mass, airborne damping and fall speed cap in radii per second. |

### Windows UI Automation

The **UI Automation terrain (geometry only)** tray switch controls a separate local worker. It probes around Inky, revisits the current target and samples farther locations and shell bars. The worker rejects offscreen, password and OctoDesk controls. Each batch contains up to 36 geometries with roles, parent keys and optional opaque runtime keys. No names, values, text strings, OCR or pixels are needed.

Depending on what an application exposes, the worker can find text lines and visible range rectangles, list and tree items, shell icons, buttons, tabs, menu items, dropdowns, inputs, toggles, tables, cells, toolbars, sliders, scrollbars, thumbs and titles. It can sample browser, chat, editor and terminal content without identifying applications. A large container alone may provide no usable line or control.

Menu, window and text changes can request earlier reconciliation. The worker normally schedules a batch every 310 ms, or every 125 ms while tracking a target. Slow providers may take longer. There is no queue of outstanding requests. Results expire after 900 ms. A recent batch from a translating window can follow its owner if size, stacking and visibility permit it. A call already in progress may finish after switching the source off.

The tracker matches geometry by parent, role, runtime identity, shape, overlap and predicted motion. Multiple distinctive line widths can establish a shared scroll displacement. Covered or removed windows invalidate contacts immediately on the next scan. A missing line can remain attached for a short grace period with decreasing confidence. A provider may reuse an ID across many rows. Identical rows and replacements at the same size and location can be ambiguous. Sampling can miss small controls or very rapid changes.

## Smart Terrain Mode

**Off by default.** In Windows Desktop Mode, right-click the OctoDesk tray icon and check **Smart Terrain Mode (local screen analysis)**. Uncheck it to stop. The setting lasts for this run. Pause, Hide and Playground Mode suspend capture and release the duplication session. Returning to an active desktop resumes the session preference. A sample in progress can finish before the worker receives a stop request.

### What the detector uses

- Before acquiring a frame, Rust requests [Windows capture exclusion](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setwindowdisplayaffinity) on its own overlay and checks the [reported display affinity](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-getwindowdisplayaffinity). If the check fails, visual analysis is unavailable. This flag can affect other recording software. Windows 10 versions before 2004 lack full exclusion support. An affinity setting alone cannot verify the behavior of every graphics driver or capture tool.
- [DXGI Desktop Duplication](https://learn.microsoft.com/en-us/windows/win32/direct3ddxgi/desktop-dup-api) supplies a monitor surface on the GPU. D3D11 copies a 256 × 256 physical-pixel region near Inky into a staging texture before CPU access. The crop stays on one display and shifts in tile-sized steps. An unchanged desktop can reuse the current crop.
- Rust converts the in-memory BGRA patch to grayscale, checks contrast, and applies 3 × 3 Sobel gradients. It groups short horizontal strokes across small gaps, accepts spans at least 32 pixels long, and looks for more continuous vertical rails at least 40 pixels long. This can pick up text baselines, code, chat bubble outlines, buttons, tables and scrollbars without classifying them.
- Three stable samples are required for the traditional long spans. The detector compares coarse brightness averages in 8 × 8 tiles at matching desktop coordinates. A changed tile breaks the span. Trimming a still span at a crop boundary leaves the surviving contacts in place.
- A second pass uses adaptive local contrast and connected components to group word shapes, rectangular outlines, dividers, icons and other contours in light or dark themes. This pass can follow motion without waiting for three stable samples. Up to 20 nearby shapes, six survey shapes, 16 stable spans and a mean RGB triple can be returned. Only the geometry, coarse shape descriptors, sample number and average color leave the analyzer. No screenshots, uploads, recognized text, keyboard history or telemetry are produced.
- The planner can walk on a line, hang below it, reach up to the next one or climb a vertical edge. Each arm selects its own grip. Loss of a supporting ledge can trigger a fall. A change beyond an attached tip need not invalidate that tip.

### Limitations

A protected-content flag from DXGI causes the entire sample to be discarded. Other protected surfaces may be blank or masked. Secure desktops, rotated displays, unavailable duplication, device loss and some remote sessions can prevent analysis. Capture failures clear the local footholds and retry after two seconds while enabled. Ordinary window geometry remains available independently.

Low contrast, tiny fonts, dense textures and decorative lines can cause misses or false grips. The scanner samples near Inky and the current target, plus one occasional survey patch on the current display. It cannot observe the entire desktop simultaneously. Shape labels are estimates. A crop can cut off a word or miss an object between samples. Similar shapes can exchange IDs during fast motion.

### Manual verification on Windows

1. Use non-sensitive content. Open **Debug navigation…** with automatic roaming enabled and check **Follow Inky up close**. Keep the inspector away from the test area. Confirm **Smart Terrain off**. With UI Automation enabled, look for individual green line or control rectangles and stable IDs.
2. Drag Inky so the center of the head is about one head diameter above a marked line or a restored window's title edge. At the default size this is about 33 logical pixels. Release and wait about three seconds for the arm readout to show a hold. For a vertical thumb, try placing Inky one diameter to its side. A clear space below makes falling easier to see.
3. While the arm is attached, scroll smoothly a few pixels at a time, or drag the title bar slowly from outside the sprite. Watch the same ID, the tip moving first, and the body trailing. A fast scroll or large jump can stretch and release the hold. A mouse press that began in another application stays with it.
4. Cover, minimize or close the supporting window, or remove a distinctive line in your own test document. Watch **Last loss** and the remaining arm loads. After the last grip fails, look for a fall followed by a side catch or landing, then recovery and renewed exploration. Repeat with another window or a thin line below.
5. To isolate local vision, turn off **UI Automation terrain** and enable **Smart Terrain Mode (local screen analysis)**. Try high-contrast words, an icon and a table in both light and dark themes. Check for pink outlines and stable yellow spans or **Smart Terrain unavailable**. Toggle it off during a visual hold. Check that shapes vanish, and that Pause, Hide and Playground Mode suspend updates. Restart the app to confirm capture starts unchecked.

### Measurements

The window scanner targets 15 Hz. A 125 ms interval normally selects every other scan for local analysis, about 7.5 Hz. A target can raise that to 15 Hz. About once per second one sample surveys a distant target or rotating location. In a release build on the development machine the analyzer averaged 0.646 ms per 256 × 256 patch across 500 synthetic step-edge iterations. Reproduce with `cargo test --release --locked --manifest-path src-tauri/Cargo.toml --lib benchmark_analyzer -- --ignored --nocapture`.

This measures the CPU image analyzer in isolation. A separate Windows release run with UI Automation on, local vision off and the inspector closed sampled the overlay plus six WebView2 processes. Across 15.57 seconds they used 3.93% of total CPU capacity on a 12-logical-processor machine. The final private memory total was 204.6 MiB, including 8.1 MiB for the Rust process. This exceeds the 120 MB target. The short run used an autonomous route and does not establish sustained CPU use or predict other desktops. Live duplication, overlay exclusion, transfer latency and capture-enabled performance still need verification.

## Windows geometry

`src-tauri/src/overlay/scanner.rs` enumerates the frontmost 128 eligible top-level windows and taskbars. It skips the current process, desktop background, minimized, invisible and cloaked windows, including windows whose cloak status cannot be verified. DWM extended frame bounds take precedence over the window rectangle. `GetTitleBarInfo` supplies geometry where available. Custom title bars may expose only the outer frame. Session-local keys allow translation and resizing without sending raw handles, process identifiers or captions.

`src-tauri/src/overlay/scanner/edges.rs` subtracts foreground rectangles from each edge in Z-order. The scanner reports the exposed spans and which side of the monitor work area meets a shell taskbar. Auto-hidden taskbars and third-party replacements can fall back to the monitor boundary.

`src/desktopGeometry.ts` exposes the latest snapshot through `desktopFeed.current` and a local `change` event. Each frame has signed physical screen bounds and a snapshot-local `zOrder` (zero is frontmost), shared across `windows` and `taskbars`. The scanner also supplies the monitor work area, the current pointer position and the primary mouse button state to the local overlay. Front windows are treated as opaque rectangles. Irregular shapes, translucent regions and rapidly moving edges can produce inaccurate grips.

To check in development, open the overlay's WebView developer console and run `const {desktopFeed} = await import('/src/desktopGeometry.ts')`. Inspect `desktopFeed.current` as you overlap, minimize and restore windows. Check negative coordinates on a display left of the primary display. Pause or hide via the tray to stop updates. The last snapshot remains available until scanning resumes.

## Test the Windows overlay

1. Start the Tauri app. Inky should appear next to the taskbar and begin roaming. Check for a transparent background, no hover controls, no title bar or shadow, and no separate overlay taskbar button. Open two nearby restored windows. Watch the navigation map as you move, overlap and minimize a supporting window. Inky should release the vanished edge and find another route.
2. Uncheck **Roam automatically**. Drag Inky over a link in Chrome or a line in VS Code. Click in a transparent corner or gap between tentacles. Chrome should follow the link or VS Code should place the caret.
3. Start selecting text outside Inky and drag across the sprite. The selection should continue in the underlying application.
4. Drag from the center of the head with the primary mouse button. Move quickly, release, and click outside the sprite again. Check that keyboard focus stays with the original application. Try **Large pixels (3×)**, then **Test circle** and switch back.
5. If possible, repeat across monitors with different display scales, including one to the left of the primary display.
6. Switch between **Playground Mode** and **Desktop Mode**. Confirm only the selected mode is visible. Select **Quit** in the tray to exit. During development, **Ctrl+C** in the terminal running Tauri is a fallback.

The overlay starts in click-through mode. Rust samples the physical cursor and primary mouse button even while the webview is ignoring input. A per-frame pixel mask defines the sprite hitbox. Test circle mode also uses an elliptical Windows region. A press keeps its original target until the button is released. If the overlay is hidden, the hitbox is cleared, or the cursor cannot be read, the overlay returns to click-through mode.

## Test the Windows tray

Right-click the purple octopus icon in the Windows notification area. Check the hidden icons menu if needed. Use **Test circle** for the stationary control checks below.

1. Drag the circle away from the center. Select **Hide**, then **Show**. The circle should return to the same position and retain its pause setting.
2. Select **Pause**. The circle should remain visible and clicks through its center should reach the application underneath. Select **Resume** and check that you can drag it again.
3. Select **Reset Position**. The circle should return near the taskbar. Reset also works while hidden or paused and leaves both settings unchanged.
4. With another application focused, press **Ctrl+Shift+O** twice. The first press hides and pauses OctoDesk. The second leaves it in that state. Select **Show** to see the paused circle, then **Resume** to interact with it.
5. Select **Quit** while hidden. The tray icon should disappear and Windows should release the shortcut.

OctoDesk registers only **Ctrl+Shift+O** with Windows. It does not record keyboard input or typed text. If the shortcut is unavailable, the tray tooltip reports it and the development terminal shows the registration error. Use **Hide** and **Pause** in the tray. Restart OctoDesk after freeing the shortcut to retry registration. To test this conflict, launch a second copy of the built executable while the first holds the shortcut.

## Try the playground

1. In **Preview**, leave **Roam automatically** on and **Animation** set to **Automatic**. Watch for changes of direction, independent tentacle movements, jumps and rest periods. Try dragging Inky by the head or using the arrow keys with the head focused. Hold Shift for larger steps.
2. Use **Animation** to preview each sequence in place and **Pixel scale** to try 1× through 4×. Switch back to **Automatic**. Uncheck **Roam automatically** for manual movement and eye tracking. Enable **Show edges** and lower Inky over the code window. Move the window slightly to carry the attached tips with it. Pull Inky away to release them.
3. Change **Max stretch** to compare the release distances. The default **120%** lets a taut arm stretch by up to 20% of its resting length. Changing the limit applies to existing grips. The edge highlights are optional.
4. Drag windows by their title bars and resize them from any edge or corner. Overlap two windows. Covering a section of a border should hide its highlight and release any tips attached there. Click an exposed area of the lower window to bring it to the front.
5. Double-click a title bar to maximize or restore. Minimize or close a window and select its taskbar icon to bring it back.
6. Toggle **Test circle** (the smiling circle icon on narrow screens) to try the original draggable circle and switch back. Change the viewport size and browser zoom, then select **Reset layout** to restore the initial arrangement.
7. Restore **Roam automatically**, leave the preview on **Automatic**, and minimize the window Inky is standing on. Watch for a fall, landing, recovery and a fresh route without any input.

## Implementation

- `src-tauri/tauri.windows.conf.json` selects `overlay.html` on Windows. `src-tauri/src/overlay.rs` reapplies the configured size after creation to avoid the Windows minimum width. The overlay capability permits native drag and close.
- `src-tauri/src/overlay/tray.rs` owns the tray menu, the emergency shortcut, and the visibility and pause settings. The overlay receives the current settings on startup and subsequent changes through a typed Tauri channel.
- `src/overlay.ts` sends the hit mask with a native movement request. Stationary animation frames publish their own mask and use slower redraws while observing, resting or sleeping. `src-tauri/src/overlay/hitbox.rs` maps it to physical window pixels. `src-tauri/src/overlay/input.rs` calls Tauri's `set_ignore_cursor_events` only when the required state changes. While hidden or paused, the worker restores click-through and waits for a message without polling.
- `src/nativeRoaming.ts` converts between physical desktop and sprite coordinates. It requests one native move at a time. Rust rejects stale positions and defers to manual input. `src/view/mockTerrain.ts` supplies the browser equivalent from the playground layout.
- `src/simulation/navigation.ts` samples visible terrain and builds walking, reaching and ballistic links on demand. `utility.ts` scores activities. `exploration.ts` selects destinations and monitor crossings. `roaming.ts` advances the state machine and integrates traction and drag at 60 fixed steps per second. `src/view/roamingDebug.ts` renders the optional diagnostics in either environment.
- `src/simulation/` holds the typed snapshots, mock state, coordinate conversions, drag constraints, and visible-edge calculations. Coordinates are CSS pixels measured from the top left of the work area. The window array is ordered from back to front.
- `src/simulation/octopus.ts` advances a damped body spring, gaze, blinking, breathing, and arm motion at 60 fixed steps per second. Catch-up is limited to six steps per frame. The browser suspends the animation loop in hidden tabs and in test circle mode.
- `src/simulation/world.ts` reconciles asynchronous detections into tracked objects. `support.ts` stores relative arm attachments, distributes load, releases failed grips and handles emergency reaches. `stroke.ts` controls independent search, extension, hold, contraction and recovery. `tentacle.ts` constrains 15 segments per arm using FABRIK. `grip.ts` intersects reach with visible spans.
- `src/simulation/motion.ts` maps movement and contacts to animation poses. `src/view/octopus.ts` draws the indexed arms, mantle and eyes separately, scaled with nearest-neighbor sampling. The Windows overlay uses a padded 80 × 80 grid at 2× or 3× logical scale. Its body center is at (40, 36) with a radius of 9 grid cells. Active poses can update every physics step. Sleep and manual previews use the slower animation frames.
- `src/main.ts` connects browser input and viewport changes to the model and renderer.

## Checks

- `npm test` runs Vitest with geometry, occlusion, DPI, overlay input, seeded roaming, route feasibility, recovery, motion and constraint fixtures.
- `npm test -- src/simulation/dynamicWorld.test.ts src/nativeRoaming.test.ts` exercises simulated moving windows, text, controls, grip failures, falling, catches and recovery. The native bridge is mocked for Vitest.
- On an interactive Windows desktop, `cargo test --manifest-path src-tauri/Cargo.toml --lib live_geometry_probe -- --ignored --nocapture` runs the actual UI Automation worker for about 2.5 seconds at a fixed sampling location. It prints aggregate counts only, samples no pixels and requires at least one visible accessible object to pass.
- `npm test -- src/simulation/expedition.test.ts --silent=false` prints six simulated minutes of destination counts, visited regions, time in the outer 10% of the screen, UI grip time, stall recoveries and five-second intervals with a destination but less than one radius of progress. The fixture uses seed 8128 and synthetic geometry only.
- `npm run build` type-checks the frontend and builds it into `dist/`.
- `cargo test --locked --manifest-path src-tauri/Cargo.toml` runs Rust tests.
- `npm run tauri build` builds the frontend, native executable, and configured installers.
