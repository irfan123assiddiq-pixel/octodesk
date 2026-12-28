pub mod diagnostics;
mod hitbox;
mod input;
mod scanner;
mod terrain;
pub mod tray;

use std::sync::mpsc::{self, Sender};
use tauri::{LogicalSize, Manager, State, WebviewWindow, WindowEvent};

use hitbox::CanvasCircle;
use input::Update;
use windows_sys::Win32::{
    Foundation::{POINT, RECT},
    Graphics::Gdi::{MONITOR_DEFAULTTONULL, MonitorFromPoint},
    UI::WindowsAndMessaging::{
        GWL_EXSTYLE, GetWindowLongW, GetWindowRect, SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER,
        SetWindowPos, WS_EX_TRANSPARENT,
    },
};

#[tauri::command]
pub fn overlay_basics(
    window: WebviewWindow,
    controls: State<'_, tray::Controls>,
) -> Option<scanner::Snapshot> {
    if window.label() != "overlay" || !controls.diagnostics()?.no_scan {
        return None;
    }
    Some(scanner::basics(window.hwnd().ok()?.0))
}

#[tauri::command]
pub fn terrain_interest(
    window: WebviewWindow,
    scans: State<'_, Sender<scanner::Update>>,
    point: Option<[i32; 2]>,
    idle: Option<bool>,
    tracking: Option<bool>,
) {
    if window.label() == "overlay" {
        diagnostics::count(&diagnostics::HINTS);
        let _ = scans.send(scanner::Update::Interest(
            point,
            idle.unwrap_or(false),
            tracking.unwrap_or(false),
        ));
    }
}

/// A stale step must not override a user drag, DPI change, or tray reset.
#[tauri::command]
pub fn move_creature(
    window: WebviewWindow,
    controls: State<'_, tray::Controls>,
    updates: State<'_, Sender<Update>>,
    hitbox: Option<CanvasCircle>,
    from: [i32; 2],
    to: [i32; 2],
) -> bool {
    diagnostics::count(&diagnostics::MOVE_IPC);
    let Some(policy) = controls.movement() else {
        return false;
    };
    if window.label() != "overlay" {
        return false;
    }
    let hitbox = hitbox.filter(|_| policy.interactive());
    let Ok(handle) = window.hwnd() else {
        return false;
    };
    let hwnd = handle.0;
    let mut r = RECT::default();
    // SAFETY: only move this non-activating overlay. No resizing or stacking changes.
    unsafe {
        // A drag that began underneath stays click-through. Only a press
        // owned by the pet blocks a physical ride on a moving window.
        if policy.interactive()
            && input::may_own_press()
            && GetWindowLongW(hwnd, GWL_EXSTYLE) as u32 & WS_EX_TRANSPARENT == 0
        {
            return false;
        }
        if GetWindowRect(hwnd, &mut r) == 0 || from != [r.left, r.top] {
            return false;
        }
        if to == from {
            if hitbox.is_some() {
                let _ = updates.send(Update::Paint(hitbox));
            }
            return true;
        }
        let w = r.right - r.left;
        let h = r.bottom - r.top;
        if to[0].abs_diff(from[0]) > w as u32 || to[1].abs_diff(from[1]) > h as u32 {
            return false;
        }
        // Signed physical body coordinates, including adjacent displays.
        let body = POINT {
            x: to[0].saturating_add(w / 2),
            y: to[1].saturating_add(h * 36 / 80),
        };
        if MonitorFromPoint(body, MONITOR_DEFAULTTONULL).is_null() {
            return false;
        }
        diagnostics::count(&diagnostics::MOVES);
        let started = std::time::Instant::now();
        let moved = SetWindowPos(
            hwnd,
            std::ptr::null_mut(),
            to[0],
            to[1],
            0,
            0,
            SWP_NOACTIVATE | SWP_NOSIZE | SWP_NOZORDER,
        ) != 0;
        scanner::MOVE_US.store(
            started.elapsed().as_micros() as u32,
            std::sync::atomic::Ordering::Relaxed,
        );
        if moved && hitbox.is_some() {
            let _ = updates.send(Update::Paint(hitbox));
        }
        moved
    }
}

#[tauri::command]
pub fn set_overlay_hitbox(
    window: WebviewWindow,
    controls: State<'_, tray::Controls>,
    updates: State<'_, Sender<Update>>,
    hitbox: Option<CanvasCircle>,
) -> Result<(), &'static str> {
    if window.label() != "overlay" {
        return Err("Only the overlay can publish its hitbox");
    }
    diagnostics::count(&diagnostics::MASK_IPC);
    if hitbox.is_some() && !controls.diagnostics().is_some_and(|d| d.interactive()) {
        return Ok(());
    }
    updates
        .send(Update::Paint(hitbox))
        .map_err(|_| "Overlay cursor tracking stopped")
}

pub fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == "overlay")
        .ok_or("Missing Windows overlay configuration")?;
    let window = app
        .get_webview_window(&config.label)
        .ok_or("Missing Windows overlay window")?;

    // Position the hidden window before the first show. Keep input disabled
    // until the renderer supplies the first pixel mask.
    diagnostics::count(&diagnostics::STYLES);
    let pass_through = window.set_ignore_cursor_events(true).is_ok();
    // Windows can impose its default minimum width during creation, before
    // the frameless window's size constraints are active.
    if let Err(error) = window.set_size(LogicalSize::new(config.width, config.height)) {
        eprintln!("Keeping the existing overlay size: {error}");
    }
    if let Err(error) = scanner::reset(&window, true) {
        eprintln!("Unable to place OctoDesk by the taskbar: {error}");
        let _ = window.center();
    }

    let (tx, rx) = mpsc::channel();
    app.manage(tx.clone());
    let scanner = window
        .hwnd()
        .ok()
        .and_then(|hwnd| scanner::start(hwnd.0 as isize).ok())
        .unwrap_or_else(|| {
            eprintln!("Desktop scanner unavailable");
            mpsc::channel().0
        });
    app.manage(scanner.clone());
    let handle = app.handle().clone();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            let _ = tx.send(Update::Stop);
            let _ = scanner.send(scanner::Update::Stop);
            if let Some(map) = handle.get_webview_window("navigation") {
                let _ = map.close();
            }
            if let Some(playground) = handle.get_webview_window("playground") {
                let _ = playground.close();
            }
        }
    });
    if let Err(error) = input::start(window.clone(), rx, pass_through) {
        eprintln!("OctoDesk will stay click-through: {error}");
    }
    tray::setup(app)?;
    if !pass_through {
        eprintln!("Keeping the overlay hidden until input safety can be restored");
        tray::hide_on_error(app.handle());
    } else if let Err(error) = show(&window) {
        eprintln!("Select Desktop Mode in the tray to retry: {error}");
    }
    Ok(())
}

pub(super) fn show(window: &WebviewWindow) -> tauri::Result<()> {
    window.show()?;
    // The shell can recreate the taskbar entry after a previously hidden
    // WebView is shown.
    window.set_skip_taskbar(true)
}
