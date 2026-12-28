use std::{
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc::{Receiver, RecvTimeoutError},
    },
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

use super::diagnostics as stats;
use super::hitbox::{CanvasCircle, Hitbox};

pub enum Update {
    Paint(Option<CanvasCircle>),
    Policy(Mode),
    Stop,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Interactive,
    Observe,
    Off,
}

#[derive(Clone, Copy, Default)]
pub(super) struct Sample {
    pub position: Option<(i32, i32)>,
    pub down: bool,
    rapid_until: Option<Instant>,
}

impl Sample {
    pub fn rapid(self) -> bool {
        self.rapid_until.is_some_and(|until| until > Instant::now())
    }

    pub(super) fn record(&mut self, position: (i32, i32), down: bool, elapsed: Duration) {
        if let Some((x, y)) = self.position {
            let delta = x.abs_diff(position.0).max(y.abs_diff(position.1));
            if delta >= 9 && f64::from(delta) >= 450. * elapsed.as_secs_f64() {
                self.rapid_until = Some(Instant::now() + Duration::from_millis(220));
            }
        }
        self.position = Some(position);
        self.down = down;
    }
}

// A single overlay, one producer. Never hold the lock across a Windows call.
static LATEST: Mutex<Sample> = Mutex::new(Sample {
    position: None,
    down: false,
    rapid_until: None,
});
static INTERACTIVE: AtomicBool = AtomicBool::new(false);

pub(super) fn latest() -> Sample {
    LATEST.lock().map(|v| *v).unwrap_or_default()
}

pub(super) fn may_own_press() -> bool {
    INTERACTIVE.load(Ordering::Acquire) && primary_down()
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
            let mut mode = Mode::Interactive;
            let mut bounds = None;
            let mut previous = Instant::now();
            let mut due = previous;
            loop {
                let now = Instant::now();
                let tracking =
                    mode == Mode::Observe || (mode == Mode::Interactive && circle.is_some());
                if now >= due
                    && (tracking || !ignoring || region.is_some() && mode != Mode::Interactive)
                {
                    if circle
                        .as_ref()
                        .is_some_and(|c| mask_expired(c.rows.is_some(), last_paint.elapsed()))
                    {
                        circle = None;
                    }
                    let (pointer, interval) =
                        if mode == Mode::Off || mode == Mode::Interactive && circle.is_none() {
                            if let Ok(mut slot) = LATEST.lock() {
                                *slot = Sample::default();
                            }
                            (None, 50)
                        } else {
                            let result = sample(
                                handle as HWND,
                                circle.as_ref(),
                                &mut region,
                                &mut bounds,
                                now - previous,
                            );
                            previous = now;
                            result
                        };
                    let next = should_ignore(ignoring, pointer);
                    if next != ignoring {
                        stats::count(&stats::STYLES);
                        if window.set_ignore_cursor_events(next).is_ok() {
                            ignoring = next;
                            INTERACTIVE.store(!next, Ordering::Release);
                        }
                    }
                    if mode != Mode::Interactive
                        && region.is_some()
                        && set_region(handle as HWND, None).is_some()
                    {
                        region = None;
                    }
                    due = now + Duration::from_millis(interval);
                }

                // New masks replace each other without rescheduling cursor queries.
                // Restore click-through before parking, retrying failed transitions.
                let parked = mode == Mode::Off || mode == Mode::Interactive && circle.is_none();
                let update =
                    if ignoring && parked && (region.is_none() || mode == Mode::Interactive) {
                        updates.recv().map_err(|_| RecvTimeoutError::Disconnected)
                    } else {
                        updates.recv_timeout(due.saturating_duration_since(Instant::now()))
                    };
                match update {
                    Ok(Update::Paint(shape)) if mode == Mode::Interactive => {
                        if shape.is_none()
                            && let Ok(mut slot) = LATEST.lock()
                        {
                            *slot = Sample::default();
                        }
                        last_paint = Instant::now();
                        if circle.is_none()
                            || shape.is_none()
                            || shape.as_ref().is_some_and(|s| s.rows.is_none())
                        {
                            due = last_paint;
                            bounds = None;
                        }
                        circle = shape;
                    }
                    Ok(Update::Paint(_)) => {}
                    Ok(Update::Policy(next)) => {
                        mode = next;
                        circle = None;
                        bounds = None;
                        due = Instant::now();
                        if let Ok(mut slot) = LATEST.lock() {
                            *slot = Sample::default();
                        }
                    }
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

fn distance((x, y): (i32, i32), b: RECT) -> u32 {
    x.abs_diff(x.clamp(b.left, b.right - 1))
        .max(y.abs_diff(y.clamp(b.top, b.bottom - 1)))
}

fn interval(distance: u32, rapid: bool, interactive: bool) -> u64 {
    match distance {
        _ if interactive || distance <= 32 => 10,
        _ if rapid || distance <= 160 => 16,
        161..=420 => 28,
        _ => 48,
    }
}

fn sample(
    hwnd: HWND,
    circle: Option<&CanvasCircle>,
    region: &mut Option<Hitbox>,
    cache: &mut Option<(RECT, Instant)>,
    elapsed: Duration,
) -> (Option<Pointer>, u64) {
    let mut cursor = POINT::default();
    stats::count(&stats::POLLS);
    // SAFETY: physical coordinates and a local output buffer.
    if unsafe { GetPhysicalCursorPos(&mut cursor) } == 0 {
        if let Ok(mut slot) = LATEST.lock() {
            *slot = Sample::default();
        }
        return (None, 50);
    }
    let position = (cursor.x, cursor.y);
    let mut state = latest();
    state.record(position, primary_down(), elapsed);
    if let Ok(mut slot) = LATEST.lock() {
        *slot = state;
    }
    let Some(circle) = circle else {
        return (None, 48);
    };
    let interactive = INTERACTIVE.load(Ordering::Acquire);
    let mut bounds = RECT::default();
    // A cached rectangle may only reject distant points. Confirm any
    // possible hit against fresh physical bounds, including during DPI changes.
    if let Some((old, time)) = *cache
        && !interactive
        && time.elapsed() < Duration::from_millis(90)
        && distance(position, old) > 160
        && circle.rows.is_some()
        && region.is_none()
    {
        bounds = old;
    } else {
        // SAFETY: only our own HWND, local output in physical pixels.
        if unsafe { IsWindowVisible(hwnd) == 0 || GetWindowRect(hwnd, &mut bounds) == 0 }
            || bounds.right <= bounds.left
            || bounds.bottom <= bounds.top
        {
            *cache = None;
            return (None, 50);
        }
        *cache = Some((bounds, Instant::now()));
    }
    let gap = distance(position, bounds);
    let delay = interval(gap, state.rapid(), interactive);
    let mut inside = false;
    if gap == 0 || region.is_some() || circle.rows.is_none() {
        let Some(hit) = circle.physical(bounds.right - bounds.left, bounds.bottom - bounds.top)
        else {
            return (None, 50);
        };
        let ellipse = (!hit.sprite).then_some(hit);
        if *region != ellipse {
            if set_region(hwnd, ellipse).is_none() {
                return (None, 50);
            }
            *region = ellipse;
        }
        if gap == 0 && !state.down {
            stats::count(&stats::HITS);
            inside = hit.contains(position, (bounds.left, bounds.top), circle.rows.as_deref());
        }
    }
    (
        Some(Pointer {
            inside,
            primary_down: state.down,
        }),
        delay,
    )
}

fn primary_down() -> bool {
    stats::count(&stats::BUTTONS);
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
fn set_region(hwnd: HWND, ellipse: Option<Hitbox>) -> Option<()> {
    stats::count(&stats::REGIONS);
    // SAFETY: SetWindowRgn takes ownership only on success. On failure we
    // release the new GDI region and leave the overlay click-through.
    unsafe {
        let Some(hit) = ellipse else {
            // Clear the old test ellipse. The per-frame sprite mask now gates input.
            return (SetWindowRgn(hwnd, std::ptr::null_mut(), 1) != 0).then_some(());
        };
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

    #[test]
    fn broad_phase_is_half_open_and_speeds_up_on_approach() {
        let b = RECT {
            left: -440,
            top: -100,
            right: -240,
            bottom: 100,
        };
        assert_eq!(distance((-440, -100), b), 0);
        assert_eq!(distance((-241, 99), b), 0);
        assert_eq!(distance((-240, 99), b), 1);
        assert_eq!(distance((-380, 100), b), 1);
        let far = distance((800, 300), b);
        assert_eq!(interval(far, false, false), 48);
        assert_eq!(interval(far, true, false), 16);
        assert_eq!(interval(far, false, true), 10);
        assert_eq!(interval(0, false, false), 10);
    }

    #[test]
    fn rapid_motion_ignores_jitter_and_expires() {
        let mut s = Sample::default();
        s.record((-100, 20), false, Duration::ZERO);
        s.record((-104, 21), false, Duration::from_millis(5));
        assert!(!s.rapid());
        s.record((-30, 21), false, Duration::from_millis(48));
        assert!(s.rapid());
        s.rapid_until = Some(Instant::now() - Duration::from_millis(1));
        assert!(!s.rapid());
    }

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
