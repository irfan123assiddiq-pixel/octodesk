mod automation;
mod edges;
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
    Foundation::{HWND, POINT, RECT},
    Graphics::Dwm::{DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute},
    Graphics::Gdi::{
        EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITOR_DEFAULTTONEAREST, MONITORINFO,
        MonitorFromWindow,
    },
    UI::Controls::{STATE_SYSTEM_INVISIBLE, STATE_SYSTEM_OFFSCREEN},
    UI::WindowsAndMessaging::{
        EnumWindows, GetClassNameW, GetPhysicalCursorPos, GetTitleBarInfo, GetWindowRect,
        GetWindowThreadProcessId, IsIconic, IsWindowVisible, TITLEBARINFO,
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
    monitors: Vec<Bounds>,
    ui_sample: u32,
    automation: bool,
    ui: Vec<automation::Surface>,
    work_area: Option<Bounds>,
    taskbar_side: Option<edges::Side>,
    cursor: Option<Cursor>,
    primary_down: bool,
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

pub(super) fn reset(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    let Some(info) = monitor_info(window.hwnd()?.0) else {
        return window.center();
    };
    let frames = scan();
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

unsafe extern "system" fn visit(hwnd: HWND, data: isize) -> i32 {
    // SAFETY: EnumWindows invokes us synchronously with the unique Snapshot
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
        let snapshot = &mut *(data as *mut Snapshot);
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
        if let Some(frame) = snapshot.windows.get_mut(count) {
            // Only the standard title-bar rectangle, never its text.
            let mut title = TITLEBARINFO {
                cbSize: size_of::<TITLEBARINFO>() as u32,
                ..Default::default()
            };
            if GetTitleBarInfo(hwnd, &mut title) != 0
                && title.rgstate[0] & (STATE_SYSTEM_INVISIBLE | STATE_SYSTEM_OFFSCREEN) == 0
            {
                frame.title = Some(title.rcTitleBar);
            }
        }
    }
    1
}

fn scan() -> Snapshot {
    let mut snapshot = Snapshot::default();
    // SAFETY: the stack allocation outlives all synchronous callbacks.
    let ok = unsafe { EnumWindows(Some(visit), (&raw mut snapshot) as isize) };
    // Discard partial Z-order on failure. The monitor remains usable terrain.
    if ok == 0 {
        return Snapshot::default();
    }
    edges::resolve(snapshot.windows.iter_mut().chain(&mut snapshot.taskbars));
    snapshot
}

fn desktop(handle: HWND) -> Snapshot {
    let mut snapshot = scan();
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
    snapshot.primary_down = super::input::primary_down();
    let mut point = POINT::default();
    let mut rect = RECT::default();
    // SAFETY: physical desktop coordinates from local output buffers.
    unsafe {
        EnumDisplayMonitors(
            std::ptr::null_mut(),
            std::ptr::null(),
            Some(display),
            (&raw mut snapshot.monitors) as isize,
        );
        if GetPhysicalCursorPos(&mut point) != 0 {
            snapshot.cursor = Some(Cursor {
                x: point.x,
                y: point.y,
            });
        }
        if GetWindowRect(handle, &mut rect) != 0 {
            snapshot.overlay = Some(Bounds {
                x: rect.left,
                y: rect.top,
                width: rect.right - rect.left,
                height: rect.bottom - rect.top,
            });
        }
    }
    snapshot
}

pub enum Update {
    Interest(Option<[i32; 2]>),
    Subscribe(Channel<Snapshot>),
    Unsubscribe,
    Active(bool),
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
            let mut enabled = false;
            let mut geometry = true;
            let mut automation = automation::Worker::new();
            let mut local = None;
            let mut interest = None;
            let period = Duration::from_secs_f64(1.0 / 15.0);
            let mut deadline = Instant::now();
            let mut channel: Option<Channel<Snapshot>> = None;
            loop {
                let update = if active && let Some(sink) = &channel {
                    let mut snapshot = desktop(handle as HWND);
                    snapshot.smart_terrain = enabled;
                    if geometry && let Some(worker) = &mut automation {
                        snapshot.automation = true;
                        snapshot.ui = worker.poll(&snapshot, interest);
                        snapshot.ui_sample = worker.sequence;
                    }
                    if enabled {
                        snapshot.terrain = local
                            .get_or_insert_with(|| super::terrain::Local::new(handle))
                            .sample(interest);
                    }
                    if sink.send(snapshot).is_err() {
                        channel = None;
                        local = None;
                        continue;
                    }
                    deadline += period;
                    let now = Instant::now();
                    if deadline <= now {
                        deadline = now + period;
                    }
                    loop {
                        match rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                            Ok(Update::Interest(point)) => interest = point,
                            other => break other,
                        }
                    }
                } else {
                    rx.recv().map_err(|_| RecvTimeoutError::Disconnected)
                };
                match update {
                    Ok(Update::Interest(point)) => {
                        interest = point;
                        continue;
                    }
                    Ok(Update::Subscribe(sink)) => channel = Some(sink),
                    Ok(Update::Unsubscribe) => {
                        channel = None;
                        local = None;
                    }
                    Ok(Update::Active(enabled)) => {
                        active = enabled;
                        if !active {
                            interest = None;
                        }
                    }
                    Ok(Update::Automation(value)) => geometry = value,
                    Ok(Update::Analyze(value)) => enabled = value,
                    Err(RecvTimeoutError::Timeout) => continue,
                    Ok(Update::Stop) | Err(RecvTimeoutError::Disconnected) => break,
                }
                if (!geometry || !active || channel.is_none())
                    && let Some(worker) = &mut automation
                {
                    worker.clear();
                }
                if !enabled || !active {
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
