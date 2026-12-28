mod capture;
mod components;
mod vision;

use serde::Serialize;
use std::time::{Duration, Instant};
use vision::Analyzer;
use windows_sys::Win32::{
    Foundation::{HWND, RECT},
    UI::WindowsAndMessaging::{
        GetWindowDisplayAffinity, GetWindowRect, IsWindowVisible, SetWindowDisplayAffinity,
        WDA_EXCLUDEFROMCAPTURE, WDA_NONE,
    },
};

const SIZE: usize = 256;
use super::scanner::Preset;
type Origin = (i32, i32);

#[derive(Clone, Serialize)]
pub struct Terrain {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    features: Vec<components::Feature>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sample: Option<u32>,
    footholds: Vec<Foothold>,
    rgb: [u8; 3],
}

#[derive(Clone, Serialize)]
struct Foothold {
    x: i32,
    y: i32,
    width: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    height: Option<i32>,
}

// Stay inside the monitor even at the taskbar. Move in tile-aligned steps
// so the overlap can reuse stability measurements from the previous patch.
fn crop(monitor: RECT, overlay: RECT, old: Option<Origin>) -> Option<Origin> {
    fn axis(lo: i32, hi: i32, center: i32, old: Option<i32>) -> Option<i32> {
        let last = hi - SIZE as i32;
        if last < lo {
            return None;
        }
        let target = (center - SIZE as i32 / 2).clamp(lo, last);
        if let Some(previous) = old
            && (lo..=last).contains(&previous)
            && previous.abs_diff(target) <= 24
        {
            return Some(previous);
        }
        let unit = vision::TILE as i32;
        Some((lo + (target - lo) / unit * unit).min(last))
    }
    Some((
        axis(
            monitor.left,
            monitor.right,
            overlay.left.midpoint(overlay.right),
            old.map(|p| p.0),
        )?,
        axis(
            monitor.top,
            monitor.bottom,
            overlay.top.midpoint(overlay.bottom),
            old.map(|p| p.1),
        )?,
    ))
}

pub struct Local {
    pub(super) last_ms: f64,
    hwnd: HWND,
    excluded: bool,
    capture: Option<capture::Patch>,
    origin: Option<Origin>,
    analyzer: Analyzer,
    survey: Analyzer,
    survey_at: Instant,
    phase: u32,
    sequence: u32,
    pending: Option<(Origin, bool, Instant)>,
    missed: bool,
    next: Instant,
    result: Option<Terrain>,
}

impl Local {
    pub fn new(handle: isize) -> Self {
        Self {
            last_ms: 0.,
            hwnd: handle as HWND,
            excluded: false,
            capture: None,
            origin: None,
            analyzer: Analyzer::default(),
            survey: Analyzer::default(),
            survey_at: Instant::now() + Duration::from_secs(1),
            phase: 0,
            sequence: 0,
            pending: None,
            missed: false,
            next: Instant::now(),
            result: None,
        }
    }

    fn verify_exclusion(&mut self) -> bool {
        let mut affinity = WDA_NONE;
        // SAFETY: only change our own top-level overlay. Never open a
        // duplication session unless Windows confirms the exclusion flag.
        unsafe {
            if !self.excluded {
                self.excluded = SetWindowDisplayAffinity(self.hwnd, WDA_EXCLUDEFROMCAPTURE) != 0;
            }
            self.excluded
                && GetWindowDisplayAffinity(self.hwnd, &mut affinity) != 0
                && affinity == WDA_EXCLUDEFROMCAPTURE
        }
    }

    fn unavailable(&mut self) -> Option<Terrain> {
        self.capture = None;
        self.pending = None;
        self.missed = false;
        self.analyzer = Analyzer::default();
        self.survey = Analyzer::default();
        self.result = None;
        self.origin = None;
        self.next = Instant::now() + Duration::from_secs(2);
        self.restore();
        None
    }

    pub fn sample(
        &mut self,
        interest: Option<[i32; 2]>,
        preset: Preset,
        idle: bool,
    ) -> Option<Terrain> {
        let now = Instant::now();
        if self.pending.is_none() && now < self.next {
            return self.result.clone();
        }
        let active = interest.is_some();
        let interval = match (preset, idle, active) {
            (_, _, true) => 115,
            (_, true, _) => 300,
            (Preset::Eco, _, _) => 190,
            (Preset::Balanced, _, _) => 150,
            (Preset::Quality, _, _) => 120,
        };
        if self.pending.is_none() {
            self.next = now + Duration::from_millis(interval);
        }
        let result = self.read(interest, !idle, preset);
        self.last_ms = now.elapsed().as_secs_f64() * 1000.;
        result
    }

    fn read(
        &mut self,
        interest: Option<[i32; 2]>,
        survey: bool,
        preset: Preset,
    ) -> Option<Terrain> {
        let now = Instant::now();
        let mut rect = RECT::default();
        // SAFETY: query only our own window geometry and visibility.
        if unsafe { IsWindowVisible(self.hwnd) == 0 || GetWindowRect(self.hwnd, &mut rect) == 0 } {
            return self.unavailable();
        }
        let Some(info) = super::scanner::monitor_info(self.hwnd) else {
            return self.unavailable();
        };
        let screen = info.rcMonitor;
        let x = rect.left.midpoint(rect.right);
        let y = rect.top + (rect.bottom - rect.top) * 36 / 80;
        let target = interest.filter(|[a, b]| {
            *a >= screen.left && *a < screen.right && *b >= screen.top && *b < screen.bottom
        });
        let distant = target.filter(|[a, b]| x.abs_diff(*a) > 96 || y.abs_diff(*b) > 96);
        // Keep sampling a nearby held object. A distant destination still
        // gets its occasional survey crop before the body reaches it.
        let explore = self.pending.is_none()
            && survey
            && (target.is_none() || distant.is_some())
            && now >= self.survey_at
            && self.result.is_some();
        let [cx, cy] = if explore {
            self.survey_at = now
                + Duration::from_millis(match preset {
                    Preset::Eco => 2200,
                    Preset::Balanced => 1250,
                    Preset::Quality => 850,
                });
            self.phase = self.phase.wrapping_add(1);
            let k = (self.phase % 35) as i32;
            distant.unwrap_or([
                screen.left + (screen.right - screen.left) * (2 * (k % 7) + 1) / 14,
                screen.top + (screen.bottom - screen.top) * (2 * (k / 7) + 1) / 10,
            ])
        } else {
            let [a, b] = target.unwrap_or([x, y]);
            [x + (a - x).clamp(-40, 40), y + (b - y).clamp(-40, 40)]
        };
        let roi = RECT {
            left: cx,
            right: cx,
            top: cy,
            bottom: cy,
        };
        let Some(origin) = crop(screen, roi, if explore { None } else { self.origin }) else {
            return self.unavailable();
        };
        // A deferred GPU read keeps its original crop and destination
        // analyzer even if Inky moved between scanner ticks.
        let (origin, explore, started) = self.pending.take().unwrap_or((origin, explore, now));
        if started.elapsed() >= Duration::from_millis(400) {
            return self.unavailable();
        }
        if !self.verify_exclusion() {
            return self.unavailable();
        }
        super::diagnostics::count(&super::diagnostics::CAPTURES);
        if self.capture.is_none() {
            self.capture = capture::Patch::open(origin).ok();
        }
        let Some(patch) = &mut self.capture else {
            return self.unavailable();
        };
        let analyzer = if explore {
            &mut self.survey
        } else {
            &mut self.analyzer
        };
        match patch.read(origin, analyzer) {
            Ok(Some(mut result)) => {
                self.missed = false;
                self.sequence = self.sequence.wrapping_add(1);
                result.sample = Some(self.sequence);
                if explore && let Some(cached) = &mut self.result {
                    cached.sample = result.sample;
                    let mut near = cached.clone();
                    near.features.extend(result.features.into_iter().take(6));
                    return Some(near);
                }
                self.origin = Some(origin);
                self.result = Some(result);
            }
            Ok(None) if patch.pending() => {
                self.pending = Some((origin, explore, started));
            }
            Ok(None) => {
                if explore {
                    return self.result.clone();
                }
                // DXGI reported an unchanged desktop after the crop moved.
                // Reopen after two misses. Allow only one
                // missed sample and only for a still-overlapping region.
                if self.missed {
                    self.capture = None;
                    self.result = None;
                }
                self.missed = !self.missed;
                if !self
                    .origin
                    .is_some_and(|(x, y)| x.abs_diff(origin.0) <= 64 && y.abs_diff(origin.1) <= 64)
                {
                    self.result = None;
                }
            }
            Err(_) => return self.unavailable(),
        }
        self.result.clone()
    }

    fn restore(&mut self) {
        if self.excluded {
            // SAFETY: restore normal capture behavior for our overlay only.
            unsafe {
                SetWindowDisplayAffinity(self.hwnd, WDA_NONE);
            }
            self.excluded = false;
        }
    }
}

impl Drop for Local {
    fn drop(&mut self) {
        self.capture = None;
        self.restore();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const PITCH: usize = SIZE * 4 + 16;

    fn fixture() -> Vec<u8> {
        let mut image = vec![0; PITCH * SIZE];
        for row in image.as_chunks_mut::<PITCH>().0.iter_mut().skip(128) {
            for pixel in row[..SIZE * 4].as_chunks_mut::<4>().0 {
                pixel.copy_from_slice(&[40, 80, 200, 255]);
            }
        }
        image
    }

    #[test]
    fn requires_stability_and_returns_only_geometry_and_mean_color() {
        let mut analyzer = Analyzer::default();
        let image = fixture();
        let mut tick = || analyzer.analyze((-300, -200), &image, PITCH);
        assert!(tick().footholds.is_empty());
        assert!(tick().footholds.is_empty());
        assert_eq!(
            serde_json::to_value(tick()).unwrap(),
            serde_json::json!({
                "rgb":[100,40,20], "footholds":[{"x":-300,"y":-72,"width":256}]
            })
        );
    }

    #[test]
    fn changing_patch_rejects_only_affected_spans() {
        let mut a = Analyzer::default();
        let mut image = fixture();
        for _ in 0..3 {
            a.analyze((0, 0), &image, PITCH);
        }
        for i in 0..8 {
            for row in image.as_chunks_mut::<PITCH>().0.iter_mut().skip(128) {
                row[96 * 4..160 * 4].fill(if i % 2 == 0 { 255 } else { 80 });
            }
            let t = a.analyze((0, 0), &image, PITCH);
            assert_eq!(t.footholds.len(), 2);
            assert_eq!(t.footholds[0].width, 96);
            assert_eq!(t.footholds[1].x, 160);
        }
    }

    #[test]
    fn flat_and_short_edges_do_not_support_anchors() {
        let mut a = Analyzer::default();
        let mut image = fixture();
        // Keep both dimensions short. A 24x128 stripe has a valid vertical edge.
        for (y, row) in image.as_chunks_mut::<PITCH>().0.iter_mut().enumerate() {
            let width = if y < 152 { 24 } else { 0 };
            row[width * 4..].fill(0);
        }
        for _ in 0..4 {
            assert!(a.analyze((0, 0), &image, PITCH).footholds.is_empty());
        }
    }

    #[test]
    fn retains_only_overlapping_world_coordinates_after_crop_motion() {
        let mut a = Analyzer::default();
        let image = fixture();
        for _ in 0..3 {
            a.analyze((-512, 24), &image, PITCH);
        }
        let t = a.analyze((-480, 24), &image, PITCH);
        assert_eq!(t.footholds.len(), 1);
        assert_eq!((t.footholds[0].x, t.footholds[0].width), (-480, 224));
        assert!(a.analyze((1000, 24), &image, PITCH).footholds.is_empty());
    }

    #[test]
    fn clamps_the_patch_inside_negative_coordinate_monitors_and_limits_jitter() {
        let monitor = RECT {
            left: -1280,
            top: -100,
            right: 0,
            bottom: 800,
        };
        let at = |x: i32, y: i32| RECT {
            left: x - 48,
            top: y - 48,
            right: x + 48,
            bottom: y + 48,
        };
        // The last aligned tile starts four pixels before the bottom limit.
        assert_eq!(crop(monitor, at(-1240, 785), None), Some((-1280, 540)));
        let p = crop(monitor, at(-500, 300), None);
        assert_eq!(crop(monitor, at(-490, 306), p), p);
        assert_eq!(
            crop(
                RECT {
                    right: -1100,
                    ..monitor
                },
                at(-1200, 0),
                None
            ),
            None
        );
    }

    #[test]
    #[ignore = "manual synthetic timing"]
    fn benchmark_analyzer() {
        let image = fixture();
        let mut a = Analyzer::default();
        let start = Instant::now();
        for _ in 0..500 {
            std::hint::black_box(a.analyze((0, 0), std::hint::black_box(&image), PITCH));
        }
        println!("mean per synthetic patch: {:?}", start.elapsed() / 500);
        let mut moving = image;
        let start = Instant::now();
        for i in 0..500 {
            moving[0] = i as u8;
            std::hint::black_box(a.analyze((0, 0), std::hint::black_box(&moving), PITCH));
        }
        println!(
            "mean per changed synthetic patch: {:?}",
            start.elapsed() / 500
        );
    }
}
