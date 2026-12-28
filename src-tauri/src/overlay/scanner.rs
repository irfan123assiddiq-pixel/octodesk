mod automation;
mod edges;
use super::{
    diagnostics::{self as stats, Diagnostics},
    input,
};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
pub(super) static MOVE_US: AtomicU32 = AtomicU32::new(0);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Preset {
    Eco,
    #[default]
    Balanced,
    Quality,
}

#[derive(Serialize)]
struct Timings {
    scan: f64,
    ui: f64,
    capture: f64,
    r#move: f64,
}

impl Preset {
    fn interval(self, idle: bool, tracking: bool) -> Duration {
        let hz = match (self, idle, tracking) {
            (_, _, true) => 15,
            (Self::Eco, true, _) => 4,
            (_, true, _) => 6,
            (Self::Eco, _, _) => 10,
            (Self::Balanced, _, _) => 12,
            (Self::Quality, _, _) => 15,
        };
        Duration::from_secs_f64(1.0 / hz as f64)
    }
}
use serde::Serialize;
use std::{
    hash::{BuildHasher, RandomState},
    sync::OnceLock,
    sync::mpsc::{self, RecvTimeoutError, Sender},
    thread,
    time::{Duration, Instant},
};
use tauri::ipc::Channel;
use windows_sys::Win32::{
    Foundation::{HWND, RECT},
    Graphics::Dwm::{DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute},
    Graphics::Gdi::{
        EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITOR_DEFAULTTONEAREST, MONITORINFO,
        MonitorFromWindow,
    },
    UI::Controls::{STATE_SYSTEM_INVISIBLE, STATE_SYSTEM_OFFSCREEN},
    UI::WindowsAndMessaging::{
        EnumWindows, GetClassNameW, GetTitleBarInfo, GetWindowRect, GetWindowThreadProcessId,
        IsIconic, IsWindowVisible, TITLEBARINFO,
    },
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct Bounds {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

impl Bounds {
    fn right(self) -> i32 {
        self.x.saturating_add(self.width)
    }
    fn bottom(self) -> i32 {
        self.y.saturating_add(self.height)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Frame {
    id: String,
    bounds: Bounds,
    z_order: usize,
    #[serde(skip)]
    title: Option<RECT>,
    edges: Vec<edges::Span>,
}

#[derive(Serialize)]
struct Cursor {
    x: i32,
    y: i32,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    #[serde(skip_serializing_if = "Option::is_none")]
    timings: Option<Timings>,
    monitors: Vec<Bounds>,
    ui_sample: u32,
    automation: bool,
    ui: Vec<automation::Surface>,
    work_area: Option<Bounds>,
    taskbar_side: Option<edges::Side>,
    cursor: Option<Cursor>,
    primary_down: bool,
    rapid: bool,
    overlay: Option<Bounds>,
    smart_terrain: bool,
    terrain: Option<super::terrain::Terrain>,
    windows: Vec<Frame>,
    taskbars: Vec<Frame>,
}

// Session-local opaque keys. Do not expose HWNDs, process IDs or provider IDs.
fn identity(value: impl std::hash::Hash) -> String {
    static SALT: OnceLock<RandomState> = OnceLock::new();
    format!(
        "{:016x}",
        SALT.get_or_init(RandomState::new).hash_one(value)
    )
}

pub(super) fn monitor_info(hwnd: HWND) -> Option<MONITORINFO> {
    let mut info = MONITORINFO {
        cbSize: size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    // SAFETY: monitor selection uses our own overlay and a sized local buffer.
    unsafe {
        let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        (GetMonitorInfoW(monitor, &mut info) != 0).then_some(info)
    }
}

unsafe extern "system" fn display(_: HMONITOR, _: HDC, rect: *mut RECT, data: isize) -> i32 {
    // SAFETY: EnumDisplayMonitors supplies a valid rectangle during this
    // synchronous callback. With a null DC it uses virtual desktop coordinates.
    unsafe {
        let r = *rect;
        let monitors = &mut *(data as *mut Vec<Bounds>);
        if r.right > r.left && r.bottom > r.top {
            monitors.push(Bounds {
                x: r.left,
                y: r.top,
                width: r.right - r.left,
                height: r.bottom - r.top,
            });
        }
    }
    1
}

pub(super) fn reset(window: &tauri::WebviewWindow, enumerate: bool) -> tauri::Result<()> {
    let Some(info) = monitor_info(window.hwnd()?.0) else {
        return window.center();
    };
    let frames = if enumerate {
        scan(None)
    } else {
        Snapshot::default()
    };
    let side =
        edges::dock(info.rcWork, info.rcMonitor, &frames.taskbars).unwrap_or(edges::Side::Bottom);
    let size = window.outer_size()?;
    let (x, y) = edges::spawn(info.rcWork, side, size.width as i32, size.height as i32);
    window.set_position(tauri::PhysicalPosition::new(x, y))
}

impl Snapshot {
    fn push(&mut self, rect: RECT, taskbar: bool) {
        let width = rect.right.saturating_sub(rect.left);
        let height = rect.bottom.saturating_sub(rect.top);
        if width <= 0 || height <= 0 {
            return;
        }
        let frame = Frame {
            id: String::new(),
            edges: Vec::new(),
            title: None,
            bounds: Bounds {
                x: rect.left,
                y: rect.top,
                width,
                height,
            },
            z_order: self.windows.len() + self.taskbars.len(),
        };
        if taskbar {
            self.taskbars.push(frame);
        } else {
            self.windows.push(frame);
        }
    }
}

// Cache successful and unavailable standard captions. Never retain handles.
// Frame bounds and occlusion are still resolved on every environmental scan.
#[derive(Default)]
struct Captions(HashMap<String, (Bounds, Option<RECT>, Instant)>);

impl Captions {
    fn get(
        &mut self,
        frame: &Frame,
        budget: &mut usize,
        read: impl FnOnce() -> Option<RECT>,
    ) -> Option<RECT> {
        let b = frame.bounds;
        let pointer = input::latest();
        let hovered = pointer
            .position
            .is_some_and(|(x, y)| x >= b.x && x < b.right() && y.abs_diff(b.y) < 80);
        let defer = pointer.rapid() || hovered || *budget == 0;
        if let Some((old, rect, at)) = self.0.get(&frame.id)
            && old.width == b.width
            && old.height == b.height
            && (at.elapsed() < Duration::from_secs(2) || defer)
        {
            let rect = (*rect)?;
            let dx = b.x.checked_sub(old.x)?;
            let dy = b.y.checked_sub(old.y)?;
            return Some(RECT {
                left: rect.left.checked_add(dx)?,
                right: rect.right.checked_add(dx)?,
                top: rect.top.checked_add(dy)?,
                bottom: rect.bottom.checked_add(dy)?,
            });
        }
        if defer {
            return None;
        }
        *budget -= 1;
        let rect = read();
        self.0.insert(frame.id.clone(), (b, rect, Instant::now()));
        rect
    }
}

struct Scan<'a> {
    snapshot: Snapshot,
    captions: Option<&'a mut Captions>,
    budget: usize,
}

unsafe extern "system" fn visit(hwnd: HWND, data: isize) -> i32 {
    // SAFETY: EnumWindows invokes us synchronously with the unique Scan
    // pointer passed by scan. All Win32 output buffers are local.
    unsafe {
        let mut pid = 0;
        if GetWindowThreadProcessId(hwnd, &mut pid) == 0
            || pid == std::process::id()
            || IsWindowVisible(hwnd) == 0
            || IsIconic(hwnd) != 0
        {
            return 1;
        }
        let mut cloaked = 0u32;
        if DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED as u32,
            (&raw mut cloaked).cast(),
            size_of::<u32>() as u32,
        ) < 0
            || cloaked != 0
        {
            return 1;
        }
        // Only classify shell surfaces. Never retain class names or query captions.
        let mut class = [0u16; 64];
        let count = GetClassNameW(hwnd, class.as_mut_ptr(), class.len() as i32);
        let matches = |name: &str| {
            class[..count as usize]
                .iter()
                .copied()
                .eq(name.encode_utf16())
        };
        if matches("Progman") || matches("WorkerW") {
            return 1;
        }
        let taskbar = matches("Shell_TrayWnd") || matches("Shell_SecondaryTrayWnd");
        let mut rect = RECT::default();
        let result = DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS as u32,
            (&raw mut rect).cast(),
            size_of::<RECT>() as u32,
        );
        if (result < 0 || rect.left >= rect.right || rect.top >= rect.bottom)
            && GetWindowRect(hwnd, &mut rect) == 0
        {
            return 1;
        }
        let scan = &mut *(data as *mut Scan);
        let snapshot = &mut scan.snapshot;
        if snapshot.windows.len() + snapshot.taskbars.len() >= 128 {
            // EnumWindows enumerates front to back. Keep the topmost frames.
            return 1;
        }
        let count = snapshot.windows.len();
        let bars = snapshot.taskbars.len();
        snapshot.push(rect, taskbar);
        if let Some(frame) = if taskbar {
            snapshot.taskbars.get_mut(bars)
        } else {
            snapshot.windows.get_mut(count)
        } {
            frame.id = identity((pid, hwnd as usize));
        }
        if let Some(frame) = snapshot.windows.get_mut(count)
            && let Some(titles) = &mut scan.captions
        {
            frame.title = titles.get(frame, &mut scan.budget, || {
                stats::count(&stats::TITLES);
                // Only the standard title-bar rectangle, never its text.
                let mut title = TITLEBARINFO {
                    cbSize: size_of::<TITLEBARINFO>() as u32,
                    ..Default::default()
                };
                if GetTitleBarInfo(hwnd, &mut title) != 0
                    && title.rgstate[0] & (STATE_SYSTEM_INVISIBLE | STATE_SYSTEM_OFFSCREEN) == 0
                {
                    Some(title.rcTitleBar)
                } else {
                    None
                }
            });
        }
    }
    1
}

fn scan(captions: Option<&mut Captions>) -> Snapshot {
    stats::count(&stats::SCANS);
    let mut context = Scan {
        snapshot: Snapshot::default(),
        captions,
        budget: 3,
    };
    // SAFETY: the stack allocation outlives all synchronous callbacks.
    let ok = unsafe { EnumWindows(Some(visit), (&raw mut context) as isize) };
    let mut snapshot = context.snapshot;
    if let Some(cache) = context.captions {
        cache
            .0
            .retain(|key, _| snapshot.windows.iter().any(|f| &f.id == key));
    }
    // Discard partial Z-order on failure. The monitor remains usable terrain.
    if ok == 0 {
        return Snapshot::default();
    }
    edges::resolve(snapshot.windows.iter_mut().chain(&mut snapshot.taskbars));
    snapshot
}

fn desktop(handle: HWND, captions: &mut Captions) -> Snapshot {
    let mut snapshot = scan(Some(captions));
    // SAFETY: synchronous callbacks, local display buffer.
    unsafe {
        EnumDisplayMonitors(
            std::ptr::null_mut(),
            std::ptr::null(),
            Some(display),
            (&raw mut snapshot.monitors) as isize,
        );
    }
    populate_overlay(handle, &mut snapshot);
    snapshot
}

// Only used to rebase free roaming on entry, drag or resize with the scanner parked.
pub(super) fn basics(handle: HWND) -> Snapshot {
    let mut snapshot = Snapshot::default();
    populate_overlay(handle, &mut snapshot);
    snapshot
}

fn populate_overlay(handle: HWND, snapshot: &mut Snapshot) {
    if let Some(info) = monitor_info(handle) {
        let r = info.rcWork;
        snapshot.taskbar_side = edges::dock(r, info.rcMonitor, &snapshot.taskbars);
        snapshot.work_area = Some(Bounds {
            x: r.left,
            y: r.top,
            width: r.right - r.left,
            height: r.bottom - r.top,
        });
    }
    let pointer = input::latest();
    snapshot.primary_down = pointer.down;
    snapshot.rapid = pointer.rapid();
    snapshot.cursor = pointer.position.map(|(x, y)| Cursor { x, y });
    let mut rect = RECT::default();
    // SAFETY: own HWND and a local physical rectangle.
    unsafe {
        if GetWindowRect(handle, &mut rect) != 0 {
            snapshot.overlay = Some(Bounds {
                x: rect.left,
                y: rect.top,
                width: rect.right - rect.left,
                height: rect.bottom - rect.top,
            });
        }
    }
}

pub enum Update {
    Interest(Option<[i32; 2]>, bool, bool),
    Profile(Preset, bool, bool),
    Subscribe(Channel<Snapshot>),
    Unsubscribe,
    Policy(bool, Diagnostics),
    Analyze(bool),
    Automation(bool),
    Stop,
}

pub fn start(handle: isize) -> std::io::Result<Sender<Update>> {
    let (tx, rx) = mpsc::channel();
    thread::Builder::new()
        .name("desktop-scanner".into())
        .spawn(move || {
            let mut active = true;
            let mut policy = Diagnostics::default();
            let mut captions = Captions::default();
            let mut enabled = false;
            let mut geometry = true;
            let mut automation = automation::Worker::new();
            let mut local = None;
            let mut interest = None;
            let mut tracking = false;
            let mut preset = Preset::default();
            let mut inspect = false;
            let mut stationary = false;
            let mut idle = false;
            let mut deadline = Instant::now();
            let mut channel: Option<Channel<Snapshot>> = None;
            loop {
                let update = if active && let Some(sink) = &channel {
                    let started = Instant::now();
                    let mut snapshot = desktop(handle as HWND, &mut captions);
                    let scan_ms = started.elapsed().as_secs_f64() * 1000.;
                    let quiet = stationary || idle || snapshot.rapid;
                    let period =
                        preset.interval(quiet, interest.is_some() || snapshot.primary_down);
                    snapshot.smart_terrain = policy.capture_allowed(enabled);
                    if geometry
                        && !policy.no_uia
                        && let Some(worker) = &mut automation
                    {
                        snapshot.automation = true;
                        worker.preset = preset;
                        worker.idle = quiet;
                        snapshot.ui = worker.poll(&snapshot, interest, tracking);
                        snapshot.ui_sample = worker.sequence;
                    }
                    if snapshot.smart_terrain {
                        snapshot.terrain = local
                            .get_or_insert_with(|| super::terrain::Local::new(handle))
                            .sample(interest, preset, quiet);
                    }
                    if inspect {
                        snapshot.timings = Some(Timings {
                            scan: scan_ms,
                            ui: automation
                                .as_ref()
                                .filter(|_| snapshot.automation)
                                .map_or(0., |worker| worker.last_ms),
                            capture: local.as_ref().map_or(0., |local| local.last_ms),
                            r#move: MOVE_US.load(Ordering::Relaxed) as f64 / 1000.,
                        });
                    }
                    if sink.send(snapshot).is_err() {
                        channel = None;
                        local = None;
                        if let Some(worker) = &mut automation {
                            worker.clear();
                        }
                        continue;
                    }
                    deadline += period;
                    let now = Instant::now();
                    if deadline <= now {
                        deadline = now + period;
                    }
                    loop {
                        match rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                            Ok(Update::Interest(point, rest, held)) => {
                                interest = point;
                                tracking = held && point.is_some();
                                idle = rest;
                            }
                            other => break other,
                        }
                    }
                } else {
                    rx.recv().map_err(|_| RecvTimeoutError::Disconnected)
                };
                match update {
                    Ok(Update::Profile(value, enabled, fixed)) => {
                        preset = value;
                        inspect = enabled;
                        stationary = fixed;
                        idle = false;
                    }
                    Ok(Update::Interest(point, rest, held)) => {
                        idle = rest;
                        interest = point;
                        tracking = held && point.is_some();
                        continue;
                    }
                    Ok(Update::Subscribe(sink)) => channel = Some(sink),
                    Ok(Update::Unsubscribe) => {
                        channel = None;
                        local = None;
                    }
                    Ok(Update::Policy(running, d)) => {
                        policy = d;
                        active = running && !d.no_scan;
                        if !active {
                            interest = None;
                            tracking = false;
                            idle = false;
                        }
                    }
                    Ok(Update::Automation(value)) => geometry = value,
                    Ok(Update::Analyze(value)) => enabled = value,
                    Err(RecvTimeoutError::Timeout) => continue,
                    Ok(Update::Stop) | Err(RecvTimeoutError::Disconnected) => break,
                }
                if (!geometry || policy.no_uia || !active || channel.is_none())
                    && let Some(worker) = &mut automation
                {
                    worker.clear();
                }
                if !enabled || policy.no_capture || !active || channel.is_none() {
                    local = None;
                }
                deadline = Instant::now();
            }
        })?;
    Ok(tx)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn title_cache_tracks_translation_invalidates_resize_and_caches_misses() {
        let mut snapshot = Snapshot::default();
        let title = RECT {
            left: -820,
            top: 100,
            right: -200,
            bottom: 130,
        };
        snapshot.push(
            RECT {
                bottom: 600,
                ..title
            },
            false,
        );
        let frame = &mut snapshot.windows[0];
        let mut cache = Captions::default();
        let mut budget = 3;
        assert_eq!(
            cache
                .get(frame, &mut budget, || Some(title))
                .unwrap()
                .bottom,
            130
        );
        frame.bounds.x += 5;
        frame.bounds.y -= 60;
        let next = cache
            .get(frame, &mut budget, || panic!("redundant query"))
            .unwrap();
        assert_eq!((next.left, next.bottom), (-815, 70));
        frame.bounds.width += 1;
        assert!(cache.get(frame, &mut budget, || None).is_none());
        assert!(
            cache
                .get(frame, &mut budget, || panic!("cached miss"))
                .is_none()
        );
        assert_eq!(budget, 1);
        frame.bounds.height += 50;
        assert!(
            cache
                .get(frame, &mut 0, || panic!("budget exhausted"))
                .is_none()
        );
    }

    #[test]
    fn quiet_scans_back_off_and_active_grips_have_priority() {
        for preset in [Preset::Eco, Preset::Balanced, Preset::Quality] {
            assert!(preset.interval(true, false) > preset.interval(false, false));
            assert_eq!(
                preset.interval(true, true),
                Duration::from_secs_f64(1.0 / 15.0)
            );
        }
        assert_eq!(Preset::default(), Preset::Balanced);
    }

    #[test]
    fn preserves_global_order_across_taskbars_and_negative_origins() {
        let mut s = Snapshot::default();
        let rect = RECT {
            left: -800,
            top: -30,
            right: 100,
            bottom: 220,
        };
        s.push(rect, false);
        s.push(RECT::default(), false);
        s.push(rect, true);
        s.push(rect, false);
        assert_eq!(s.windows[0].bounds.x, -800);
        assert_eq!(s.windows[0].bounds.width, 900);
        assert_eq!(s.taskbars[0].z_order, 1);
        assert_eq!(s.windows[1].z_order, 2);
    }
}
