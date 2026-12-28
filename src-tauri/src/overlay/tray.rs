use std::sync::{Mutex, mpsc::Sender};

use serde::Serialize;
use tauri::{
    AppHandle, Manager, State, WebviewWindow,
    ipc::Channel,
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::TrayIconBuilder,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

use super::diagnostics::Diagnostics;
use super::input::{Mode, Update};
use super::scanner;

const EMERGENCY: &str = "Ctrl+Shift+O";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct OverlayStatus {
    diagnostics: Diagnostics,
    preset: scanner::Preset,
    playground: bool,
    inspecting: bool,
    roaming: bool,
    #[serde(rename = "testCircle")]
    test_circle: bool,
    visible: bool,
    paused: bool,
}

enum Action {
    Diagnose(Diagnostics),
    Performance(scanner::Preset),
    Playground(bool),
    Inspect(bool),
    ToggleRoaming,
    ToggleCircle,
    ToggleVisibility,
    TogglePause,
    Emergency,
}

impl OverlayStatus {
    const INITIAL: Self = Self {
        diagnostics: Diagnostics::OFF,
        preset: scanner::Preset::Balanced,
        playground: false,
        inspecting: false,
        roaming: true,
        test_circle: false,
        visible: true,
        paused: false,
    };

    fn active(self) -> bool {
        self.visible && !self.paused && !self.playground
    }

    fn input(self) -> Mode {
        if !self.active() || self.diagnostics.no_cursor {
            Mode::Off
        } else if self.diagnostics.pass_through {
            Mode::Observe
        } else {
            Mode::Interactive
        }
    }

    fn playground_state(self, reset: bool) -> PlaygroundStatus {
        PlaygroundStatus {
            suspended: !self.playground || !self.visible || self.paused,
            reset,
        }
    }

    fn after(mut self, action: Action) -> Self {
        match action {
            Action::Diagnose(d) => self.diagnostics = d,
            Action::Performance(value) => self.preset = value,
            Action::Playground(value) => self.playground = value,
            Action::Inspect(value) => self.inspecting = value,
            Action::ToggleRoaming => self.roaming = !self.roaming,
            Action::ToggleCircle => self.test_circle = !self.test_circle,
            Action::ToggleVisibility => self.visible = !self.visible,
            Action::TogglePause => self.paused = !self.paused,
            Action::Emergency => {
                self.visible = false;
                self.paused = true;
            }
        }
        self
    }

    fn visibility_label(self) -> &'static str {
        if self.visible { "Hide" } else { "Show" }
    }

    fn pause_label(self) -> &'static str {
        if self.paused { "Resume" } else { "Pause" }
    }
}

struct Session {
    status: OverlayStatus,
    renderer: Option<Channel<OverlayStatus>>,
    playground: Option<Channel<PlaygroundStatus>>,
}

#[derive(Serialize)]
pub struct PlaygroundStatus {
    suspended: bool,
    reset: bool,
}

pub struct Controls {
    session: Mutex<Session>,
    visibility: MenuItem<tauri::Wry>,
    pause: MenuItem<tauri::Wry>,
}

impl Controls {
    pub(super) fn diagnostics(&self) -> Option<Diagnostics> {
        self.session.lock().ok().map(|s| s.status.diagnostics)
    }

    pub(super) fn movement(&self) -> Option<Diagnostics> {
        self.session
            .lock()
            .ok()
            .map(|s| s.status)
            .filter(|s| s.active() && s.roaming && !s.test_circle && !s.diagnostics.no_move)
            .map(|s| s.diagnostics)
    }
}

// A newly mounted webview receives the current state before its first draw.
#[tauri::command]
pub fn watch_overlay(
    window: WebviewWindow,
    controls: State<'_, Controls>,
    renderer: Channel<OverlayStatus>,
    desktop: Channel<scanner::Snapshot>,
    scans: State<'_, Sender<scanner::Update>>,
) -> Result<(), String> {
    if window.label() != "overlay" {
        return Err("Only the overlay can subscribe".into());
    }
    let mut session = controls.session.lock().map_err(|e| e.to_string())?;
    renderer.send(session.status).map_err(|e| e.to_string())?;
    session.renderer = Some(renderer);
    if scans.send(scanner::Update::Subscribe(desktop)).is_err() {
        eprintln!("Desktop scanning unavailable. Manual movement is still available.");
    }
    Ok(())
}

#[tauri::command]
pub fn watch_playground(
    window: WebviewWindow,
    controls: State<'_, Controls>,
    renderer: Channel<PlaygroundStatus>,
) -> Result<(), String> {
    if window.label() != "playground" {
        return Err("Only the playground can subscribe".into());
    }
    let mut session = controls.session.lock().map_err(|e| e.to_string())?;
    renderer
        .send(session.status.playground_state(false))
        .map_err(|e| e.to_string())?;
    session.playground = Some(renderer);
    Ok(())
}

fn apply(app: &AppHandle, action: Action) -> Result<(), Box<dyn std::error::Error>> {
    let controls = app.state::<Controls>();
    let mut session = controls
        .session
        .lock()
        .map_err(|_| "Overlay state unavailable")?;
    let previous = session.status;
    let next = previous.after(action);
    if next == previous {
        return Ok(());
    }
    session.status = next;
    let renderer = session.renderer.clone();
    let playground = session.playground.clone();
    drop(session);

    // Each consumer must still receive the transition if another has gone
    // away, for example while the webview is reloading during development.
    let updates = app.state::<Sender<Update>>();
    if previous.preset != next.preset
        || previous.inspecting != next.inspecting
        || previous.roaming != next.roaming
        || previous.test_circle != next.test_circle
    {
        let _ = app
            .state::<Sender<scanner::Update>>()
            .send(scanner::Update::Profile(
                next.preset,
                next.inspecting,
                !next.roaming || next.test_circle,
            ));
    }
    if previous.active() != next.active() || previous.diagnostics != next.diagnostics {
        let _ = app
            .state::<Sender<scanner::Update>>()
            .send(scanner::Update::Policy(next.active(), next.diagnostics));
    }
    if previous.input() != next.input() && updates.send(Update::Policy(next.input())).is_err() {
        eprintln!("OctoDesk cursor tracking stopped");
    }
    if let Some(renderer) = renderer
        && let Err(error) = renderer.send(next)
    {
        eprintln!("OctoDesk could not notify the renderer: {error}");
    }
    if let Some(playground) = playground {
        let _ = playground.send(next.playground_state(false));
    }
    if previous.visible != next.visible || previous.playground != next.playground {
        let desktop = next.visible && !next.playground;
        for (label, visible) in [
            ("overlay", desktop),
            ("playground", next.visible && next.playground),
            ("navigation", desktop && next.inspecting),
        ] {
            if let Some(window) = app.get_webview_window(label) {
                let result = if visible && label == "overlay" {
                    super::show(&window)
                } else if visible {
                    window.show()
                } else {
                    window.hide()
                };
                if let Err(error) = result {
                    eprintln!("Cannot change {label} visibility: {error}");
                }
            }
        }
    }
    if previous.visible != next.visible {
        controls.visibility.set_text(next.visibility_label())?;
    }
    if previous.paused != next.paused {
        controls.pause.set_text(next.pause_label())?;
    }
    Ok(())
}

fn dispatch(app: &AppHandle, action: Action) {
    if let Err(error) = apply(app, action) {
        eprintln!("OctoDesk could not update the overlay: {error}");
    }
}

pub(super) fn hide_on_error(app: &AppHandle) {
    dispatch(app, Action::Emergency);
}

fn register_emergency(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    app.plugin(tauri_plugin_global_shortcut::Builder::new().build())?;
    app.global_shortcut()
        .on_shortcut(EMERGENCY, |app, _, event| {
            if event.state() == ShortcutState::Pressed {
                dispatch(app, Action::Emergency);
            }
        })?;
    Ok(())
}

fn playground_mode(app: &AppHandle) -> tauri::Result<()> {
    let window = if let Some(window) = app.get_webview_window("playground") {
        window
    } else {
        let window = tauri::WebviewWindowBuilder::new(
            app,
            "playground",
            tauri::WebviewUrl::App("index.html".into()),
        )
        .title("OctoDesk · Mock Playground")
        .visible(false)
        .inner_size(1100.0, 740.0)
        .min_inner_size(360.0, 360.0)
        .build()?;
        let handle = app.clone();
        window.on_window_event(move |event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                dispatch(&handle, Action::Playground(false));
            }
        });
        window
    };
    dispatch(app, Action::Playground(true));
    if window.is_visible()? {
        window.unminimize()?;
        window.set_focus()?;
    }
    Ok(())
}

fn desktop_mode(app: &AppHandle) {
    let controls = app.state::<Controls>();
    let Ok(session) = controls.session.lock() else {
        return;
    };
    let status = session.status;
    drop(session);
    if status.playground {
        dispatch(app, Action::Playground(false));
    } else if let Some(window) = app.get_webview_window("overlay") {
        // Selecting the current mode explicitly doubles as a renderer restart.
        let _ = app.state::<Sender<Update>>().send(Update::Paint(None));
        let _ = app
            .state::<Sender<scanner::Update>>()
            .send(scanner::Update::Unsubscribe);
        if status.visible {
            let _ = super::show(&window);
        }
        if let Err(error) = window.reload() {
            eprintln!("Cannot restart the desktop renderer: {error}");
        }
    }
}

fn reset_position(app: &AppHandle) {
    let controls = app.state::<Controls>();
    let Ok(session) = controls.session.lock() else {
        return;
    };
    if session.status.playground {
        if let Some(playground) = &session.playground {
            let _ = playground.send(session.status.playground_state(true));
        }
        return;
    }
    if session.status.diagnostics.no_move {
        return;
    }
    let scan = !session.status.diagnostics.no_scan;
    drop(session);
    if let Some(window) = app.get_webview_window("overlay")
        && let Err(error) = scanner::reset(&window, scan)
    {
        eprintln!("Cannot reposition OctoDesk: {error}");
    }
}

fn inspect(app: &AppHandle) -> tauri::Result<()> {
    if !app
        .state::<Controls>()
        .session
        .lock()
        .is_ok_and(|s| s.status.visible && !s.status.playground)
    {
        return Ok(());
    }
    if let Some(map) = app.get_webview_window("navigation") {
        map.show()?;
        map.unminimize()?;
        return map.set_focus();
    }
    let map = tauri::WebviewWindowBuilder::new(
        app,
        "navigation",
        tauri::WebviewUrl::App("navigation.html".into()),
    )
    .title("OctoDesk · Navigation")
    .inner_size(880.0, 600.0)
    .min_inner_size(400.0, 360.0)
    .build()?;
    dispatch(app, Action::Inspect(true));
    let handle = app.clone();
    map.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
            dispatch(&handle, Action::Inspect(false));
        }
    });
    Ok(())
}

pub fn setup(app: &tauri::App) -> tauri::Result<()> {
    let status = OverlayStatus::INITIAL;
    let item = |id, label| MenuItem::with_id(app, id, label, true, None::<&str>);
    let visibility = item("visibility", status.visibility_label())?;
    let pause = item("pause", status.pause_label())?;
    let reset = item("reset", "Reset Position")?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = item("quit", "Quit")?;
    let analysis = CheckMenuItem::with_id(
        app,
        "analysis",
        "Smart Terrain Mode (local screen analysis)",
        true,
        false,
        None::<&str>,
    )?;
    let circle = CheckMenuItem::with_id(app, "circle", "Test circle", true, false, None::<&str>)?;
    let roam = CheckMenuItem::with_id(
        app,
        "roaming",
        "Roam automatically",
        true,
        true,
        None::<&str>,
    )?;
    let large =
        CheckMenuItem::with_id(app, "large", "Large pixels (3×)", true, false, None::<&str>)?;
    let debug = item("navigation", "Debug navigation and performance…")?;
    let desktop = item("desktop", "Desktop Mode")?;
    let playground = item("playground", "Playground Mode")?;
    let automation = CheckMenuItem::with_id(
        app,
        "automation",
        "UI Automation terrain (geometry only)",
        true,
        true,
        None::<&str>,
    )?;
    let eco = CheckMenuItem::with_id(app, "eco", "Eco (30 FPS)", true, false, None::<&str>)?;
    let balanced = CheckMenuItem::with_id(
        app,
        "balanced",
        "Balanced (60 FPS)",
        true,
        true,
        None::<&str>,
    )?;
    let quality = CheckMenuItem::with_id(
        app,
        "quality",
        "High Quality (60 FPS)",
        true,
        false,
        None::<&str>,
    )?;
    let performance =
        tauri::menu::Submenu::with_items(app, "Performance", true, &[&eco, &balanced, &quality])?;
    let check = |id, label| CheckMenuItem::with_id(app, id, label, true, false, None::<&str>);
    let pass = check("diag-pass", "Permanent click-through")?;
    let cursor = check("diag-cursor", "Disable cursor tracking")?;
    let movement = check("diag-move", "Disable native window repositioning")?;
    let uia = check("diag-uia", "Disable UI Automation")?;
    let capture = check("diag-capture", "Disable screen capture")?;
    let scan = check("diag-scan", "Disable environmental scanning")?;
    let diagnostics = tauri::menu::Submenu::with_items(
        app,
        "Developer diagnostics (session only)",
        true,
        &[&pass, &cursor, &movement, &uia, &capture, &scan],
    )?;
    let menu = Menu::with_items(
        app,
        &[
            &visibility,
            &pause,
            &reset,
            &desktop,
            &playground,
            &roam,
            &large,
            &circle,
            &analysis,
            &automation,
            &performance,
            &diagnostics,
            &debug,
            &separator,
            &quit,
        ],
    )?;
    app.manage(Controls {
        session: Mutex::new(Session {
            status,
            renderer: None,
            playground: None,
        }),
        visibility,
        pause,
    });

    let tooltip = match register_emergency(app.handle()) {
        Ok(()) => format!("OctoDesk · {EMERGENCY} hides and pauses"),
        Err(error) => {
            eprintln!("OctoDesk could not register {EMERGENCY}: {error}");
            format!("OctoDesk · {EMERGENCY} unavailable. Use Hide and Pause in the tray.")
        }
    };
    TrayIconBuilder::with_id("octodesk")
        .icon(tauri::include_image!("icons/tray.png"))
        .tooltip(tooltip)
        .menu(&menu)
        .on_menu_event(move |app, event| match event.id.as_ref() {
            id if id.starts_with("diag-") => {
                let Ok(d) = (|| -> tauri::Result<Diagnostics> {
                    Ok(Diagnostics {
                        pass_through: pass.is_checked()?,
                        no_cursor: cursor.is_checked()?,
                        no_move: movement.is_checked()?,
                        no_uia: uia.is_checked()?,
                        no_capture: capture.is_checked()?,
                        no_scan: scan.is_checked()?,
                    })
                })() else {
                    return;
                };
                let _ = reset.set_enabled(!d.no_move);
                let _ = large.set_enabled(!d.no_move);
                dispatch(app, Action::Diagnose(d));
            }
            "desktop" => desktop_mode(app),
            "playground" => {
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(error) = playground_mode(&handle) {
                        eprintln!("Cannot open Mock Playground: {error}");
                        dispatch(&handle, Action::Playground(false));
                    }
                });
            }
            "eco" | "balanced" | "quality" => {
                use scanner::Preset;
                let preset = match event.id.as_ref() {
                    "eco" => Preset::Eco,
                    "quality" => Preset::Quality,
                    _ => Preset::Balanced,
                };
                for (item, value) in [
                    (&eco, Preset::Eco),
                    (&balanced, Preset::Balanced),
                    (&quality, Preset::Quality),
                ] {
                    let _ = item.set_checked(value == preset);
                }
                dispatch(app, Action::Performance(preset));
            }
            "navigation" => {
                let handle = app.clone();
                // WebView2 creation must not block a synchronous Windows callback.
                tauri::async_runtime::spawn(async move {
                    if let Err(error) = inspect(&handle) {
                        eprintln!("Cannot open navigation inspector: {error}");
                    }
                });
            }
            "roaming" => dispatch(app, Action::ToggleRoaming),
            "large" => {
                if !app
                    .state::<Controls>()
                    .diagnostics()
                    .is_some_and(|d| !d.no_move)
                {
                    return;
                }
                let size = if large.is_checked().unwrap_or(false) {
                    240.0
                } else {
                    160.0
                };
                if let Some(window) = app.get_webview_window("overlay") {
                    let before = window
                        .outer_position()
                        .and_then(|p| Ok((p, window.outer_size()?)));
                    if let Err(error) = window.set_size(tauri::LogicalSize::new(size, size)) {
                        eprintln!("Cannot scale OctoDesk: {error}");
                        let _ = large.set_checked(size == 160.0);
                    } else if let Ok((p, old)) = before
                        && let Ok(new) = window.outer_size()
                    {
                        let _ = window.set_position(tauri::PhysicalPosition::new(
                            p.x + (old.width as i32 - new.width as i32) / 2,
                            p.y + (old.height as i32 - new.height as i32) * 36 / 80,
                        ));
                    }
                }
            }
            "circle" => dispatch(app, Action::ToggleCircle),
            "automation" => {
                let enabled = automation.is_checked().unwrap_or(false);
                let _ = app
                    .state::<Sender<scanner::Update>>()
                    .send(scanner::Update::Automation(enabled));
            }
            "analysis" => {
                let enabled = analysis.is_checked().unwrap_or(false);
                let _ = app
                    .state::<Sender<scanner::Update>>()
                    .send(scanner::Update::Analyze(enabled));
            }
            "visibility" => dispatch(app, Action::ToggleVisibility),
            "pause" => dispatch(app, Action::TogglePause),
            "reset" => reset_position(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .build(app)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diagnostic_overrides_compose_and_never_grant_capture() {
        let start = OverlayStatus::INITIAL;
        assert_eq!(start.input(), Mode::Interactive);
        let mut d = Diagnostics {
            pass_through: true,
            ..Diagnostics::default()
        };
        assert_eq!(start.after(Action::Diagnose(d)).input(), Mode::Observe);
        d.no_cursor = true;
        assert_eq!(start.after(Action::Diagnose(d)).input(), Mode::Off);
        assert!(!d.interactive());
        d.no_cursor = false;
        d.no_move = true;
        d.no_uia = true;
        assert!(!d.capture_allowed(false));
        assert!(d.capture_allowed(true));
        d.no_capture = true;
        assert!(!d.capture_allowed(true));
        d.no_capture = false;
        d.no_scan = true;
        assert!(!d.capture_allowed(true));
        let state = start.after(Action::Diagnose(d));
        assert_eq!(state.after(Action::TogglePause).input(), Mode::Off);
        assert_eq!(state.after(Action::Diagnose(Diagnostics::default())), start);
    }

    #[test]
    fn modes_are_exclusive_and_do_not_cancel_an_emergency() {
        let desktop = OverlayStatus::INITIAL;
        assert!(desktop.active());
        assert!(desktop.playground_state(false).suspended);
        let playground = desktop.after(Action::Playground(true));
        assert!(!playground.active());
        assert!(!playground.playground_state(false).suspended);
        assert!(
            playground
                .after(Action::TogglePause)
                .playground_state(false)
                .suspended
        );
        assert_eq!(playground.after(Action::Playground(false)), desktop);
        let hidden = playground
            .after(Action::Emergency)
            .after(Action::Playground(false));
        assert!(hidden.paused && !hidden.visible && !hidden.active());
    }

    #[test]
    fn hiding_suspends_work_without_changing_pause_preference() {
        let running = OverlayStatus::INITIAL;
        let hidden = running.after(Action::ToggleVisibility);
        assert!(!hidden.active());
        assert_eq!(hidden.visibility_label(), "Show");
        assert_eq!(hidden.pause_label(), "Pause");
        assert_eq!(hidden.after(Action::ToggleVisibility), running);
        let paused = hidden
            .after(Action::TogglePause)
            .after(Action::ToggleVisibility);
        assert!(!paused.active());
        assert_eq!(paused.pause_label(), "Resume");
    }

    #[test]
    fn emergency_is_idempotent_and_show_does_not_resume() {
        let emergency = OverlayStatus::INITIAL.after(Action::Emergency);
        for state in [
            OverlayStatus::INITIAL.after(Action::TogglePause),
            OverlayStatus::INITIAL.after(Action::ToggleVisibility),
        ] {
            assert_eq!(state.after(Action::Emergency), emergency);
        }
        assert_eq!(emergency.after(Action::Emergency), emergency);
        assert!(!emergency.visible);
        assert!(emergency.paused);
        assert!(!emergency.after(Action::ToggleVisibility).active());
        assert!(!emergency.after(Action::TogglePause).active());
        assert!(
            emergency
                .after(Action::ToggleVisibility)
                .after(Action::TogglePause)
                .active()
        );
    }
}
