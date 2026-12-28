# Windows release profiling

## Test conditions

The baseline was the existing Windows x64 release executable in the workspace on 27 December 2026. The comparison used the optimized release build in Balanced mode on the same machine. Both ran with a 144 Hz display callback, a 200 × 200 physical-pixel overlay, a dedicated WebView2 profile, the inspector closed and Smart Terrain off. The comparison covers the capture-off path. A subsequent adjustment to distant surveys affects only the optional capture path. Each case used an eight-second observation. Automatic routes and the proportion of time spent observing varied. These are short samples of this desktop.

The timing probe counted calls to draw the indexed sprite onto the visible canvas. An unchanged image can stay on screen while the window moves. The frame intervals include intentional idle frame limits. They do not measure compositor presentation. The separate in-app monitor measures frame processing and counts uploads independently.

| Case | Draws/s before → after | Mean interval, ms | P95, ms | P99, ms | CPU, % | End private MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Basic roaming | 55.2 → 52.7 | 18.1 → 18.9 | 32.5 → 34.7 | 48.7 → 41.8 | 4.03 → 3.83 | 229.9 → 217.6 |
| UI Automation | 56.4 → 56.2 | 17.7 → 17.7 | 31.6 → 28.1 | 48.3 → 34.9 | 4.46 → 4.12 | 215.0 → 190.1 |
| UI Automation with scrolling and window motion | 57.0 → 57.6 | 17.5 → 17.3 | 31.6 → 21.4 | 48.3 → 35.2 | 5.70 → 5.11 | 183.6 → 181.5 |
| Stationary manual preview | 9.9 → 9.9 | 100.0 → 100.1 | 105.8 → 104.5 | 106.7 → 105.0 | 1.50 → 1.33 | 190.0 → 187.4 |
| Paused | 0 → 0 | — | — | — | 0.22 → 1.19 | 183.6 → 175.6 |

CPU is process time divided by elapsed time and logical processor count, summed for OctoDesk and six WebView2 processes. Private bytes were sampled from the same process tree. UI Automation working set totals ended at 449.4 and 412.7 MiB respectively. Working sets can count shared pages more than once. The timing probe requested a separate animation callback even while paused. The paused app submitted zero draws and zero measured IPC requests. A six-second follow-up without that probe measured 0.04% CPU.

Basic roaming had a worse P95 and slightly fewer draws per second. P99 improved in all three moving tests. The 204.6 MiB figure from the prior project notes was exceeded in some runs. The 120 MB memory and 5% CPU goals remain unproven. Windows GPU engine snapshot sums were 2 before and after with UI Automation and 2 → 3 while scrolling. They are instantaneous counters across engines and cannot establish total GPU utilization or DWM latency.

A separate two-minute run with UI Automation on, no inspector and no renderer profiler averaged 194.8 MiB private memory across all seven processes. One-second samples ranged from 171.9 to 235.3 MiB. The six successive 20-second means were 189.9, 210.7, 188.8, 185.3, 195.7 and 198.6 MiB. Memory fell after the first peak and rose again later. OctoDesk itself used 12.5–12.9 MiB at the 30-second checkpoints. Most of the variation was in a WebView2 child. CPU averaged 3.77% during this run, which overlapped a separate release compilation. A longer test under normal workloads is still needed to assess sustained growth.

## Performance inspector

A separate release run sampled short active windows after switching presets in the tray. The inspector was open. Each sample had zero missed intervals at the selected rate. Physics includes any fixed steps and navigation decisions in the update. The last SetWindowPos call and the average IPC round trip have different measurement windows.

| Preset | FPS | Mean / P95 / P99 ms | Physics / draw / mask ms | Window scan Hz | Last SetWindowPos ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Balanced | 60.3 | 16.6 / 21.1 / 21.5 | 0.10 / 0.15 / 0.02 | 12 | 0.59 |
| Eco | 29.9 | 33.4 / 35.5 / 36.0 | 0.18 / 0.15 / 0.01 | 10 | 0.66 |
| High Quality | 59.9 | 16.7 / 21.0 / 21.2 | 0.12 / 0.19 / 0.01 | 15 | 1.20 |

The movement API can still contribute to stutter outside the time spent inside SetWindowPos. These samples cannot establish cause or exclude compositor delays. The automatic poses, background activity and a concurrent build also affect comparisons across short inspector samples.

## Where the time went

- Before optimization, a combined synthetic desktop with 32 UI rectangles and 12 visual spans took about 6.1 ms for a cold surface route. After optimization the same query averaged 2.57 ms in the final isolated run. Individual physics steps, rasterization and masks were under 0.2 ms each in that fixture. The graph now expands only reached buckets and retains their links until geometry changes.
- In the UI Automation case, completed IPC callbacks measured 56.9 → 56.1 per second. Mean movement round trips were 3.24 → 3.59 ms. With the moving fixture they were 3.59 → 4.04 ms and the optimized P99 reached 12 ms. The benefit of the change is that a delayed acknowledgement can no longer suspend the next normal physics step. The adapter retains one outstanding movement and bounds how far simulation can get ahead.
- The canvas upload and blit averaged 0.061 → 0.083 ms per submitted image in the UI Automation sample. This excludes rasterization, compositing and monitor presentation. The renderer reuses its path, palette, layer, output buffers and hit masks. A 900 ms mask heartbeat keeps the existing native watchdog effective.
- In a separate WebView2 allocation sample, 80 polls of the JavaScript heap 100 ms apart showed 40.76 → 25.19 MiB estimated allocations. The heap ranged from 9.62–18.67 → 6.41–13.66 MiB. Drops exceeding one MiB between polls went from seven to four. These are signs of collection pressure. They cannot tell how long a garbage collection paused the renderer.
- The release geometry-only smoke test measured mean UI Automation batches of 44.1 and 51.7 ms in two runs. Cached property requests, limited probes and coalesced events keep that work on a separate thread. The budget stops further calls, but cannot interrupt a provider already inside a COM call.
- A synthetic 256 × 256 step edge repeated 500 times averaged 0.674 ms before and 0.050–0.095 ms across two runs after caching. Changing one pixel every iteration took 0.717–1.531 ms in the optimized runs. This measures the analyzer in isolation. No live DXGI acquisition, transfer latency or actual screen content was measured. Smart Terrain alone and together with UI Automation were exercised with synthetic data only.

### Synthetic tracking costs

Mean microseconds per operation from the final isolated Vitest run. The graph column includes forced navigation construction and applying the graph. Ordinary unchanged scans skip rebuilds. The first case includes JIT warmup. No Windows APIs, compositor or Canvas blits participate in this table.

| Fixture | Object matching | Graph | Route | Physics | Sprite | Mask |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Basic | 24 | 35 | 383 | 78 | 120 | 10 |
| UI rectangles | 133 | 89 | 1924 | 57 | 58 | 9 |
| Visual spans | 42 | 39 | 126 | 49 | 39 | 8 |
| Both | 133 | 92 | 2570 | 46 | 38 | 8 |
| Both with scrolling and translation | 195 | 117 | 1990 | 64 | 49 | 9 |

## Repeating the checks

1. Run `npm test` and `npm run build`. For individual CPU timings use `npm test -- src/performance.bench.test.ts --silent=false`. For the seeded six-minute run use `npm test -- src/simulation/expedition.test.ts --silent=false`.
2. Run `cargo test --manifest-path src-tauri/Cargo.toml`. Run the opt-in synthetic benchmark with `cargo test --release --locked --manifest-path src-tauri/Cargo.toml --lib benchmark_analyzer -- --ignored --nocapture`. The separate `live_geometry_probe` test uses only UI Automation and needs an interactive desktop with at least one accessible object.
3. Run `npm run tauri build -- --bundles nsis` and launch `src-tauri\target\release\octodesk.exe` directly. Keep Smart Terrain unchecked. Use the tray to compare basic roaming with UI Automation off, then on. Reset Position before each observation. Test a moving restored window and scroll a document gently while a tip is planted.
4. Open **Debug navigation and performance…**. Watch active frames for several seconds per preset. Check frame intervals, uploads, missed frames, mask and IPC costs, scan rates and object counts. Confirm that the grip follows the moving object and releases on loss. Try the same interaction with Chrome and VS Code at different display scales. Check that a selection started underneath continues through the sprite.
5. Close the inspector before measuring process totals. In Task Manager or Process Explorer include the WebView2 children. Compare the manual stationary preview, automatic sleep, Pause, Hide and Resume. For a compositor investigation use a Windows graphics trace with presentation and DWM events. Check for memory growth over a longer working session.

Smart Terrain is a separate explicit opt-in. No benchmark automatically enables it.

## Desktop hover comparison

### What the audit established

- Before this change, every received sprite mask could wake the cursor loop early. The scanner read the cursor and button again, and every motion command checked the primary button. The existing code already guarded Tauri's ignore-cursor-events call against repeated states. The installed Windows backend maps that flag to `WS_EX_TRANSPARENT` and `WS_EX_LAYERED`.
- Every eligible application frame previously requested `GetTitleBarInfo` on every scan. The current cache keeps both successful and missing results, allows three fresh queries per pass, and avoids refreshing hovered captions. Frame rectangles still use DWM with a window-rectangle fallback.
- UI Automation previously subscribed to desktop-subtree events including text changes. The current worker subscribes to top-level menu and window changes, checks cursor proximity before dispatch and again on the COM thread, and pauses discovery during rapid motion. A call already running in an external provider can finish late. Suspended requests are discarded.
- The native motion path still validates the actual overlay origin with `GetWindowRect` to reject stale steps after manual dragging or a DPI change. It uses `SWP_NOACTIVATE | SWP_NOSIZE | SWP_NOZORDER`. Identical rounded positions skip motion IPC. Small steps can use the sprite padding for one frame. Physics, animation, sprite alpha and hit testing share the same presentation.

### Reproducing the hover test on Windows

1. Use the same monitor, DPI, window layout and display settings for all trials. Start with **Quit**, confirm the OctoDesk process has exited, and close the performance inspector. Record a baseline with the creature absent.
2. In VS Code, File Explorer and a browser such as Chrome, sweep left and right across Minimize, Maximize/Restore and Close for 10 seconds without clicking. Stop on each button. Note missed highlights, a highlight trailing the pointer or a previous highlight that stays lit. Repeat on browser Back, Forward and Reload. Scroll an editor, a long Explorer folder and a browser page, then repeat the sweep.
3. Launch `src-tauri\target\release\octodesk.exe` in Balanced mode with Smart Terrain unchecked. Repeat the same sequence with the creature far away and moving, then nearby. Compare **Pause** while visible, **Resume**, **Hide** while unpaused, **Show** and **Quit**. Give each transition two seconds. Repeat in reverse order to check for warm-up effects.
4. With the app running, open **Developer diagnostics (session only)**. Test one switch at a time. First disable UI Automation, then native window repositioning. Compare each with the normal case before testing permanent click-through, disabled cursor tracking, disabled environmental scanning and disabled capture. Leave Smart Terrain off for the capture-off control. Disabling capture while it is already off cannot measure the cost of live capture. Do not change the performance preset between comparisons.
5. A repeatable improvement with only UI Automation disabled would point toward provider traffic. Improvement only with repositioning disabled would justify a trace of window movement and composition. Improvement only with tracking disabled would implicate the polling or pointer-dependent paths. The switches interact. Environmental scanning also suspends UI Automation and capture, and a fixed overlay changes the route and visible content beneath it.
6. Restore all switches. Check selection drags starting underneath the pet, dragging a painted arm past the window boundary, clicks through gaps, keyboard focus remaining in the editor, mixed-DPI displays, and tracking a moving or scrolling object. Repeat after Pause and Hide. Ctrl+Shift+O remains the emergency hide and pause shortcut.

For local counters in an overlay development console, read `await window.__TAURI_INTERNALS__.invoke("overlay_activity")` twice and subtract. These are cumulative counts of OctoDesk calls, including attempts. No coordinates, text, application identities or pixels are included. There is no reporting timer. Close the console for subjective testing.

| Counter | Operation |
| --- | --- |
| `polls`, `buttons` | Physical cursor reads and primary mouse button checks |
| `hits` | Exact hit tests inside the overlay bounds |
| `styles`, `regions` | Tauri click-through requests and changes to the native test ellipse |
| `moves` | Automatic SetWindowPos calls |
| `moveIpc`, `maskIpc`, `hints` | Incoming move commands, standalone hit masks and terrain hints. A move with a mask counts once. |
| `scans`, `titles`, `probes` | EnumWindows passes, standard caption queries and UI Automation point requests |
| `captures` | Local capture attempts after the exclusion check |

### How presentation was sampled

A separate non-activating, click-through WinForms window drew a 90 × 12 test strip. A timer posted an update to its own UI thread with a requested interval of 16 ms and at most one pending update. The probe measured time from posting to callback dispatch and to drawing in OnPaint. It also timed a separate [DwmFlush](https://learn.microsoft.com/en-us/windows/win32/api/dwmapi/nf-dwmapi-dwmflush) after each paint. That wait applies to the calling process. It cannot establish when VS Code displayed a hover highlight. No input was generated, intercepted or recorded. The test used a separate WebView2 profile with the inspector closed and Smart Terrain off.

The initial comparison on December 28 exposed up to 264 UI Automation point probes in 7.02 seconds while tracking a target. Disabling native motion produced overlapping paint timings with the running case. The next change kept the frequent target checks but spaced out the surrounding searches. A WebView wrapper failed to count commands reliably, so IPC counts are taken at the native command handlers.

### Final Windows release results on December 28

The rows follow the actual test order. Each had 193–197 observations after an 800 ms warm-up, with about six seconds of timing and seven seconds of counter changes. The three time columns show the 95th percentile in milliseconds. The rate columns show calls per second. The click-through trial coincided with a rest. The stationary trials kept the sprite animating with repositioning disabled.

| State | Dispatch | Paint | DwmFlush | Moves/s | Standalone masks/s | Polls/s | UIA points/s | Scans/s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Closed before | 0.61 | 1.41 | 7.75 | — | — | — | — | — |
| Running A | 0.77 | 1.82 | 7.39 | 23.9 | 32.9 | 32.3 | 25.9 | 12.1 |
| Repositioning off A | 0.66 | 1.45 | 7.66 | 0.0 | 57.7 | 32.1 | 25.0 | 12.0 |
| Repositioning off B | 0.79 | 1.44 | 7.42 | 0.0 | 58.9 | 32.2 | 24.1 | 12.1 |
| Running B | 0.74 | 1.68 | 7.52 | 20.5 | 35.0 | 32.2 | 25.2 | 12.1 |
| UI Automation off A | 0.79 | 1.47 | 7.50 | 25.2 | 32.6 | 29.8 | 0.0 | 12.0 |
| UI Automation off B | 0.84 | 1.74 | 7.12 | 25.7 | 29.1 | 18.7 | 0.0 | 11.8 |
| Scanning off | 0.59 | 1.27 | 7.58 | 24.6 | 31.8 | 18.7 | 0.0 | 0.0 |
| Permanent click-through | 0.86 | 1.72 | 7.76 | 0.0 | 0.0 | 16.3 | 13.4 | 6.7 |
| Tracking off | 0.95 | 1.56 | 7.69 | 22.2 | 0.0 | 0.0 | 24.2 | 12.0 |
| Capture disabled | 0.75 | 1.56 | 7.46 | 30.1 | 29.9 | 18.8 | 23.8 | 12.0 |
| Paused | 0.91 | 1.73 | 8.06 | 0.0 | 0.0 | 0.0 | 0.0 | 0.0 |
| Hidden | 0.86 | 1.62 | 7.60 | 0.0 | 0.0 | 0.0 | 0.0 | 0.0 |
| Running C | 0.91 | 1.79 | 7.38 | 16.5 | 33.0 | 32.1 | 23.9 | 13.5 |
| Closed after | 0.83 | 1.80 | 7.72 | — | — | — | — | — |

A repeat with the creature moving in permanent click-through mode recorded 175 moves, 116 polls and no standalone masks in 7.12 seconds. Switching to disabled environmental scanning recorded 157 moves, zero scans, zero caption queries and zero UIA points in 7.07 seconds. Paint P95 in these trials was 1.56 and 1.59 ms respectively. Restoring normal operation produced 1.56 ms with 196 moves and 92 scans in 7.05 seconds.

**Confirmed in this run.** Each movement IPC resulted in one automatic native move. The first two running trials delivered 55.5–56.8 combined move and standalone mask commands per second, including 20.5–23.9 native moves. Coalescing moves can shift work to standalone mask updates. The test did not show an equivalent reduction in total IPC. The same trials counted 25 and 31 title-bar queries across 85 scans each. With the pointer away, all measured intervals had zero precise hit tests, style requests and region changes. Tracking off stopped cursor and button reads. Pause and Hide stopped every counted operation. Capture stayed off throughout, so disabling a live capture session remains unverified.

**What remains uncertain.** With native repositioning off, paint P95 measured 1.44–1.45 ms compared with 1.68–1.82 ms in the adjacent running trials. Closed baselines themselves ranged from 1.41 to 1.80 ms. The two UI Automation off samples also varied. No consistent presentation delay emerged from the flush timings. Background activity, application layout and the creature's changing route can all affect short trials. The data supports checking native motion and provider activity separately in the affected apps. It does not establish a cause for the delayed VS Code highlight or confirm a fix.
