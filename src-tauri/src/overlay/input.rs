use std::{
    sync::mpsc::{Receiver, RecvTimeoutError},
    thread,
    time::{Duration, Instant},
};

use tauri::WebviewWindow;
use windows_sys::Win32::{
    Foundation::{HWND, POINT, RECT},
    Graphics::Gdi::{CreateEllipticRgn, DeleteObject, SetWindowRgn},
    UI::{
        Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON, VK_RBUTTON},
        WindowsAndMessaging::{
            GetPhysicalCursorPos, GetSystemMetrics, GetWindowRect, IsWindowVisible, SM_SWAPBUTTON,
        },
    },
};

use super::hitbox::{CanvasCircle, Hitbox};

pub enum Update {
    Paint(Option<CanvasCircle>),
    Active(bool),
    Stop,
}

struct Pointer {
    inside: bool,
    primary_down: bool,
}

fn should_ignore(ignoring: bool, pointer: Option<Pointer>) -> bool {
    match pointer {
        // Missing geometry or a failed Windows query always fails open.
        None => true,
        // Keep the owner of the original press until physical release. This
        // also lets selections started in an underlying app cross the circle.
        Some(p) if p.primary_down => ignoring,
        Some(p) => !p.inside,
    }
}

fn mask_expired(sprite: bool, elapsed: Duration) -> bool {
    // The sprite repaints at 10 Hz. A static test circle publishes only on resize.
    sprite && elapsed >= Duration::from_secs(2)
}

pub fn start(
    window: WebviewWindow,
    updates: Receiver<Update>,
    pass_through: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    let handle = window.hwnd()?.0 as isize;
    thread::Builder::new()
        .name("overlay-cursor".into())
        .spawn(move || {
            let mut circle: Option<CanvasCircle> = None;
            let mut last_paint = Instant::now();
            let mut region = None;
            let mut ignoring = pass_through;
            let mut active = true;
            loop {
                if circle
                    .as_ref()
                    .is_some_and(|c| mask_expired(c.rows.is_some(), last_paint.elapsed()))
                {
                    circle = None;
                }
                let pointer = circle
                    .as_ref()
                    .filter(|_| active)
                    .and_then(|shape| sample(handle as HWND, shape, &mut region));
                let interval = if pointer.is_some() { 16 } else { 200 };
                let next = should_ignore(ignoring, pointer);
                if next != ignoring && window.set_ignore_cursor_events(next).is_ok() {
                    ignoring = next;
                }

                // Block without a timer once click-through is restored. Keep the
                // last circle so a show/resume works even before the next paint.
                let update = if ignoring && (!active || circle.is_none()) {
                    updates.recv().map_err(|_| RecvTimeoutError::Disconnected)
                } else {
                    updates.recv_timeout(Duration::from_millis(interval))
                };
                match update {
                    Ok(Update::Paint(shape)) => {
                        last_paint = Instant::now();
                        circle = shape;
                    }
                    Ok(Update::Active(enabled)) => active = enabled,
                    Err(RecvTimeoutError::Timeout) => {}
                    Ok(Update::Stop) | Err(RecvTimeoutError::Disconnected) => break,
                }
            }
            if !ignoring {
                let _ = window.set_ignore_cursor_events(true);
            }
        })?;
    Ok(())
}

fn sample(hwnd: HWND, circle: &CanvasCircle, region: &mut Option<Hitbox>) -> Option<Pointer> {
    let mut cursor = POINT::default();
    let mut bounds = RECT::default();
    // SAFETY: these functions only query our overlay HWND and write to local
    // output buffers. Tauri's per-monitor DPI awareness keeps both in pixels.
    unsafe {
        if IsWindowVisible(hwnd) == 0
            || GetWindowRect(hwnd, &mut bounds) == 0
            || GetPhysicalCursorPos(&mut cursor) == 0
        {
            return None;
        }
    }
    let hit = circle.physical(bounds.right - bounds.left, bounds.bottom - bounds.top)?;
    if *region != Some(hit) {
        set_region(hwnd, hit)?;
        *region = Some(hit);
    }
    // SAFETY: read only the physical primary mouse button, including for
    // users who swap buttons. No keyboard keys or input history are read.
    Some(Pointer {
        inside: hit.contains(
            (cursor.x, cursor.y),
            (bounds.left, bounds.top),
            circle.rows.as_deref(),
        ),
        primary_down: primary_down(),
    })
}

pub(super) fn primary_down() -> bool {
    // SAFETY: query only the configured primary mouse button.
    unsafe {
        let button = if GetSystemMetrics(SM_SWAPBUTTON) == 0 {
            VK_LBUTTON
        } else {
            VK_RBUTTON
        };
        GetAsyncKeyState(i32::from(button)) < 0
    }
}

// A native region excludes the transparent corners even between cursor polls.
fn set_region(hwnd: HWND, hit: Hitbox) -> Option<()> {
    // SAFETY: SetWindowRgn takes ownership only on success. On failure we
    // release the new GDI region and leave the overlay click-through.
    unsafe {
        if hit.sprite {
            // Clear the old test ellipse. The per-frame sprite mask now gates input.
            return (SetWindowRgn(hwnd, std::ptr::null_mut(), 1) != 0).then_some(());
        }
        let region = CreateEllipticRgn(
            (hit.x - hit.radius).round() as i32,
            (hit.y - hit.radius).round() as i32,
            (hit.x + hit.radius).round() as i32,
            (hit.y + hit.radius).round() as i32,
        );
        if region.is_null() {
            return None;
        }
        if SetWindowRgn(hwnd, region, 1) == 0 {
            DeleteObject(region);
            return None;
        }
    }
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pointer(inside: bool, primary_down: bool) -> Option<Pointer> {
        Some(Pointer {
            inside,
            primary_down,
        })
    }

    #[test]
    fn stale_renderer_cannot_leave_an_interactive_sprite_mask() {
        assert!(!mask_expired(true, Duration::from_millis(180)));
        assert!(mask_expired(true, Duration::from_secs(2)));
        assert!(!mask_expired(false, Duration::from_secs(60)));
    }

    #[test]
    fn drag_stays_interactive_until_release_outside() {
        assert!(!should_ignore(true, pointer(true, false)));
        assert!(!should_ignore(false, pointer(false, true)));
        assert!(should_ignore(false, pointer(false, false)));
    }

    #[test]
    fn drag_started_underneath_never_transfers_to_overlay() {
        assert!(should_ignore(true, pointer(true, true)));
        assert!(!should_ignore(true, pointer(true, false)));
    }

    #[test]
    fn missing_input_restores_click_through() {
        assert!(should_ignore(false, None));
        assert!(should_ignore(true, None));
    }
}
