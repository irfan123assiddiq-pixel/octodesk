//! Best effort, geometry-only UIA probes. No name, value or text properties.
use super::{Bounds, Preset, Snapshot, input, stats};
use serde::Serialize;
use std::{
    sync::Arc,
    sync::atomic::{AtomicBool, Ordering},
    sync::mpsc::{self, Receiver, SyncSender},
    thread,
    time::{Duration, Instant},
};
use windows::Win32::{
    Foundation::POINT,
    System::{
        Com::{
            CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx,
            CoUninitialize, SAFEARRAY,
        },
        Ole::{
            SafeArrayDestroy, SafeArrayGetDim, SafeArrayGetElement, SafeArrayGetLBound,
            SafeArrayGetUBound, SafeArrayGetVartype,
        },
        Variant::{VT_I4, VT_R8},
    },
    UI::Accessibility::*,
};

static DIRTY: AtomicBool = AtomicBool::new(false);

// No properties are read from the sender. Coalesce bursts into one early
// reconciliation on the MTA worker, with periodic polling as fallback.
#[windows_core::implement(IUIAutomationEventHandler)]
struct Changes;
impl IUIAutomationEventHandler_Impl for Changes_Impl {
    fn HandleAutomationEvent(
        &self,
        _: windows_core::Ref<IUIAutomationElement>,
        _: UIA_EVENT_ID,
    ) -> windows_core::Result<()> {
        DIRTY.store(true, Ordering::Relaxed);
        Ok(())
    }
}

fn subscribe(client: &IUIAutomation) {
    // SAFETY: registration and removal are both performed on the UIA worker.
    unsafe {
        if let Ok(root) = client.GetRootElement() {
            let handler: IUIAutomationEventHandler = Changes.into();
            for event in [
                UIA_MenuOpenedEventId,
                UIA_Window_WindowOpenedEventId,
                UIA_Window_WindowClosedEventId,
            ] {
                let _ = client.AddAutomationEventHandler(
                    event,
                    &root,
                    TreeScope_Children,
                    None,
                    &handler,
                );
            }
        }
    }
}

#[allow(non_upper_case_globals)] // Preserve the Windows SDK's constant names.
fn role(kind: UIA_CONTROLTYPE_ID) -> &'static str {
    match kind {
        UIA_ButtonControlTypeId | UIA_SplitButtonControlTypeId => "button",
        UIA_ListItemControlTypeId | UIA_TreeItemControlTypeId => "item",
        UIA_MenuItemControlTypeId | UIA_MenuControlTypeId => "menu",
        UIA_ComboBoxControlTypeId => "dropdown",
        UIA_EditControlTypeId => "input",
        UIA_CheckBoxControlTypeId | UIA_RadioButtonControlTypeId => "toggle",
        UIA_SliderControlTypeId => "slider",
        UIA_ScrollBarControlTypeId => "scrollbar",
        UIA_ThumbControlTypeId => "thumb",
        UIA_TabItemControlTypeId => "tab",
        UIA_TextControlTypeId | UIA_HyperlinkControlTypeId => "text",
        UIA_DataItemControlTypeId | UIA_HeaderItemControlTypeId => "cell",
        UIA_TableControlTypeId | UIA_DataGridControlTypeId => "table",
        UIA_ImageControlTypeId => "icon",
        UIA_ToolBarControlTypeId => "toolbar",
        UIA_TitleBarControlTypeId => "caption",
        UIA_WindowControlTypeId => "dialog",
        _ => "control",
    }
}

const LIMIT: usize = 36;
const TTL: Duration = Duration::from_millis(900);
const TRANSLATION_TTL: Duration = Duration::from_millis(275);

#[derive(Clone, PartialEq, Eq, Debug, Serialize)]
pub(super) struct Surface {
    bounds: Bounds,
    line: bool,
    role: &'static str,
    runtime: Option<String>,
    parent: Option<String>,
}

fn contains(b: Bounds, p: POINT) -> bool {
    p.x >= b.x && p.x < b.right() && p.y >= b.y && p.y < b.bottom()
}

fn intersection(a: Bounds, b: Bounds) -> Option<Bounds> {
    let x = a.x.max(b.x);
    let y = a.y.max(b.y);
    let width = a.right().min(b.right()).saturating_sub(x);
    let height = a.bottom().min(b.bottom()).saturating_sub(y);
    (width >= 5 && height >= 3).then_some(Bounds {
        x,
        y,
        width,
        height,
    })
}

// Avoid probing hovered controls. Only a planted grip following an active
// drag may cross the exclusion area. Recheck on the COM thread before each hit.
fn allowed(p: POINT, pointer: input::Sample, tracking: bool) -> bool {
    if pointer.rapid() && !tracking {
        return false;
    }
    (tracking && pointer.down)
        || !pointer
            .position
            .is_some_and(|(x, y)| p.x.abs_diff(x) < 112 && p.y.abs_diff(y) < 64)
}

// A long line or toolbar can contain the pointer even when the probe point
// lies outside the cursor halo. Only use geometry from the current layout.
fn hovered_control(p: POINT, pointer: input::Sample, cached: &[Surface]) -> bool {
    pointer.position.is_some_and(|(x, y)| {
        cached
            .iter()
            .any(|item| contains(item.bounds, p) && contains(item.bounds, POINT { x, y }))
    })
}

fn discovery_interval(preset: Preset) -> Duration {
    // Checking a planted grip can run faster than surveying its neighbours.
    // Keep the survey within the world's short missing-observation grace.
    Duration::from_millis(if preset == Preset::Quality { 180 } else { 240 })
}

struct Request {
    cancelled: Arc<AtomicBool>,
    tracking: bool,
    budget: Duration,
    time: Instant,
    frames: Vec<Bounds>,
    owners: Vec<String>,
    monitors: Vec<Bounds>,
    probes: Vec<POINT>,
}

impl Request {
    fn expired(&self) -> bool {
        self.cancelled.load(Ordering::Acquire) || self.time.elapsed() >= self.budget
    }

    fn current(&self, snapshot: &Snapshot, frames: &[Bounds], since: Instant) -> bool {
        self.time >= since
            && self.time.elapsed() < TTL
            && self.frames == frames
            && self.monitors == snapshot.monitors
    }

    // A batch can arrive one scan behind a continuously dragged window.
    // Carry a recently observed local rectangle only through a translation.
    // Resizes, changes in stacking, missing owners and new overlaps invalidate it.
    fn translated(&self, item: &Surface, frames: &[Bounds]) -> Option<Surface> {
        let parent = item.parent.as_ref()?;
        let i = self.owners.iter().position(|id| id == parent)?;
        let a = self.frames.get(i)?;
        let b = frames.get(i)?;
        if a.width != b.width || a.height != b.height {
            return None;
        }
        let mut next = item.clone();
        next.bounds.x = b.x.checked_add(item.bounds.x.checked_sub(a.x)?)?;
        next.bounds.y = b.y.checked_add(item.bounds.y.checked_sub(a.y)?)?;
        if intersection(*b, next.bounds) != Some(next.bounds)
            || !self
                .monitors
                .iter()
                .any(|screen| intersection(*screen, next.bounds) == Some(next.bounds))
            || frames[..i]
                .iter()
                .any(|front| intersection(*front, next.bounds).is_some())
        {
            return None;
        }
        Some(next)
    }

    fn push(
        &self,
        p: POINT,
        rect: Bounds,
        role: &'static str,
        runtime: &Option<String>,
        result: &mut Vec<Surface>,
    ) {
        if result.len() >= LIMIT {
            return;
        }
        let Some(screen) = self.monitors.iter().find(|b| contains(**b, p)) else {
            return;
        };
        let Some(mut bounds) = intersection(rect, *screen) else {
            return;
        };
        // Reject obscured controls conservatively. The first window at the
        // probe point owns the visible region. Desktop icons can have no owner.
        let mut parent = None;
        for (index, &frame) in self.frames.iter().enumerate() {
            if contains(frame, p) {
                let Some(visible) = intersection(bounds, frame) else {
                    return;
                };
                bounds = visible;
                parent = self.owners.get(index).cloned();
                break;
            }
            if intersection(bounds, frame).is_some() {
                return;
            }
        }
        let line = role == "line" || role == "text";
        if (line && bounds.height > 96)
            || (!line && (bounds.width > 720 || (bounds.height > 160 && bounds.width > 60)))
        {
            return;
        }
        let surface = Surface {
            bounds,
            line,
            role,
            runtime: runtime.clone(),
            parent,
        };
        if !result.contains(&surface) {
            result.push(surface);
        }
    }
}

// Large editors can return hundreds of rectangles in document order.
// Prefer a line under this probe and spend only a few of the available
// slots on nearby fragments, leaving room for other applications.
fn line_boxes(
    pattern: &IUIAutomationTextPattern,
    request: &Request,
    p: POINT,
    bounds: Bounds,
    runtime: &Option<String>,
    out: &mut Vec<Surface>,
) {
    let mut lines = Vec::new();
    let mut read = |range: &IUIAutomationTextRange| {
        // SAFETY: only geometry is requested from the worker-owned range.
        if let Ok(array) = unsafe { range.GetBoundingRectangles() }
            && !array.is_null()
        {
            let _ = Rectangles(array).read(|rect| {
                if let Some(line) = intersection(rect, bounds)
                    && line.height <= 96
                {
                    lines.push(line);
                }
            });
        }
    };
    // SAFETY: these local COM interfaces never leave the MTA worker.
    // Either pattern operation can fail independently on custom providers.
    unsafe {
        if let Ok(line) = pattern.RangeFromPoint(p)
            && line.ExpandToEnclosingUnit(TextUnit_Line).is_ok()
        {
            read(&line);
        }
        // Nearby probes often hit the same document. Still query the line at
        // each point, but enumerate its visible ranges only once per batch.
        let already_sampled = runtime.is_some()
            && out
                .iter()
                .any(|s| s.role == "line" && s.runtime == *runtime);
        if !already_sampled
            && !request.expired()
            && let Ok(ranges) = pattern.GetVisibleRanges()
            && let Ok(count) = ranges.Length()
        {
            for i in 0..count.min(6) {
                if request.expired() {
                    break;
                }
                if let Ok(range) = ranges.GetElement(i) {
                    read(&range);
                }
            }
        }
    }
    lines.sort_unstable_by_key(|b| {
        let dx = p.x.abs_diff(p.x.clamp(b.x, b.right()));
        let dy = p.y.abs_diff(p.y.clamp(b.y, b.bottom()));
        dy.saturating_mul(2).saturating_add(dx)
    });
    let cap = (out.len() + 5).min(LIMIT);
    for line in lines {
        request.push(p, line, "line", runtime, out);
        if out.len() >= cap {
            break;
        }
    }
}

struct Rectangles(*mut SAFEARRAY);
impl Drop for Rectangles {
    fn drop(&mut self) {
        // SAFETY: owned non-null result from GetBoundingRectangles or GetRuntimeId.
        unsafe {
            let _ = SafeArrayDestroy(self.0);
        }
    }
}

fn runtime_id(item: &IUIAutomationElement) -> Option<String> {
    // SAFETY: validate dimensionality and scalar type before reading i32s.
    unsafe {
        let array = item.GetRuntimeId().ok()?;
        if array.is_null() {
            return None;
        }
        let _owned = Rectangles(array);
        if SafeArrayGetDim(array) != 1 || SafeArrayGetVartype(array).ok()? != VT_I4 {
            return None;
        }
        let start = SafeArrayGetLBound(array, 1).ok()?;
        let end = SafeArrayGetUBound(array, 1).ok()?;
        if !(0..32).contains(&end.checked_sub(start)?) {
            return None;
        }
        let mut parts = Vec::new();
        for i in start..=end {
            let mut part = 0i32;
            SafeArrayGetElement(array, &i, std::ptr::from_mut(&mut part).cast()).ok()?;
            parts.push(part);
        }
        Some(super::identity(parts))
    }
}

impl Rectangles {
    fn read(&self, mut emit: impl FnMut(Bounds)) -> windows::core::Result<()> {
        let array = self.0;
        // SAFETY: UIA returns x,y,width,height doubles. Validate the array
        // type before copying into local doubles. Never request text.
        unsafe {
            if SafeArrayGetDim(array) != 1 || SafeArrayGetVartype(array)? != VT_R8 {
                return Ok(());
            }
            let start = SafeArrayGetLBound(array, 1)?;
            let end = SafeArrayGetUBound(array, 1)?;
            for index in (start..=end).step_by(4).take(96) {
                if end.saturating_sub(index) < 3 {
                    break;
                }
                let mut values = [0.0_f64; 4];
                for (i, value) in values.iter_mut().enumerate() {
                    SafeArrayGetElement(
                        array,
                        &(index + i as i32),
                        std::ptr::from_mut(value).cast(),
                    )?;
                }
                if values.iter().all(|n| n.is_finite() && n.abs() < 1e7) {
                    let [x, y, width, height] = values.map(|v| v.round() as i32);
                    emit(Bounds {
                        x,
                        y,
                        width,
                        height,
                    });
                }
            }
        }
        Ok(())
    }
}

fn eligible(pid: i32, password: bool, offscreen: bool) -> bool {
    pid > 0 && pid as u32 != std::process::id() && !password && !offscreen
}

fn geometry_cache(client: &IUIAutomation) -> windows::core::Result<IUIAutomationCacheRequest> {
    // Batch the five geometric and eligibility properties into the same
    // cross-process request. No names, value properties or text are cached.
    unsafe {
        let cache = client.CreateCacheRequest()?;
        for id in [
            UIA_ProcessIdPropertyId,
            UIA_IsPasswordPropertyId,
            UIA_IsOffscreenPropertyId,
            UIA_BoundingRectanglePropertyId,
            UIA_ControlTypePropertyId,
        ] {
            cache.AddProperty(id)?;
        }
        Ok(cache)
    }
}

#[allow(non_upper_case_globals)] // Windows SDK control types in matches!
fn probe(
    client: &IUIAutomation,
    cache: &IUIAutomationCacheRequest,
    request: &Request,
    p: POINT,
    out: &mut Vec<Surface>,
) -> windows::core::Result<()> {
    // SAFETY: all interfaces are acquired and released on this one MTA
    // worker. Unavailable providers and failed privacy checks skip the probe.
    unsafe {
        stats::count(&stats::PROBES);
        let mut element = client.ElementFromPointBuildCache(p, cache)?;
        let walker = client.ControlViewWalker()?;
        let mut chain = Vec::new();
        for level in 0..3 {
            let pid = element.CachedProcessId()?;
            if level > 0 && pid <= 0 {
                break;
            }
            if !eligible(
                pid,
                element.CachedIsPassword()?.as_bool(),
                element.CachedIsOffscreen()?.as_bool(),
            ) {
                return Ok(());
            }
            chain.push(element.clone());
            if level == 2 {
                break;
            }
            if request.expired() {
                return Ok(());
            }
            let Ok(parent) = walker.GetParentElementBuildCache(&element, cache) else {
                break;
            };
            element = parent;
        }
        for (level, item) in chain.iter().enumerate() {
            if request.expired() {
                break;
            }
            let r = item.CachedBoundingRectangle()?;
            let bounds = Bounds {
                x: r.left,
                y: r.top,
                width: r.right.saturating_sub(r.left),
                height: r.bottom.saturating_sub(r.top),
            };
            let kind = item.CachedControlType()?;
            // A hit on an icon or a label can have a useful enclosing
            // tab, table cell, toolbar button or shell item as its parent.
            let role = role(kind);
            let id = runtime_id(item);
            if level == 0 || role != "control" {
                request.push(p, bounds, role, &id, out);
            }
            if out.len() >= LIMIT || request.expired() {
                break;
            }
            if !matches!(
                kind,
                UIA_EditControlTypeId
                    | UIA_DocumentControlTypeId
                    | UIA_TextControlTypeId
                    | UIA_CustomControlTypeId
                    | UIA_PaneControlTypeId
            ) {
                continue;
            }
            let Ok(pattern) =
                item.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId)
            else {
                continue;
            };
            line_boxes(&pattern, request, p, bounds, &id, out);
            break;
        }
    }
    Ok(())
}

type ResultBatch = (Request, Vec<Surface>, f64);
pub(super) struct Worker {
    pub(super) idle: bool,
    pub(super) preset: Preset,
    pub(super) last_ms: f64,
    pub(super) sequence: u32,
    tx: SyncSender<Option<Request>>,
    cancelled: Arc<AtomicBool>,
    rx: Receiver<ResultBatch>,
    last: Option<ResultBatch>,
    next: Instant,
    next_discovery: Instant,
    since: Instant,
    phase: usize,
    last_poll: Instant,
}

impl Worker {
    pub(super) fn new() -> Option<Self> {
        let (tx, requests) = mpsc::sync_channel::<Option<Request>>(0);
        let (results, rx) = mpsc::sync_channel(1);
        thread::Builder::new()
            .name("ui-geometry".into())
            .spawn(move || {
                // SAFETY: balanced initialization and teardown on a fresh thread.
                unsafe {
                    if CoInitializeEx(None, COINIT_MULTITHREADED).is_err() {
                        return;
                    }
                    if let Ok(client) = CoCreateInstance::<_, IUIAutomation>(
                        &CUIAutomation,
                        None,
                        CLSCTX_INPROC_SERVER,
                    ) {
                        let cache = geometry_cache(&client);
                        let mut listening = false;
                        loop {
                            let received = if listening {
                                requests.recv_timeout(Duration::from_millis(700))
                            } else {
                                requests
                                    .recv()
                                    .map_err(|_| mpsc::RecvTimeoutError::Disconnected)
                            };
                            let request = match received {
                                Ok(Some(request)) => request,
                                Ok(None) | Err(mpsc::RecvTimeoutError::Timeout) => {
                                    if listening {
                                        let _ = client.RemoveAllEventHandlers();
                                        listening = false;
                                    }
                                    continue;
                                }
                                Err(_) => break,
                            };
                            if !listening && !request.expired() {
                                subscribe(&client);
                                listening = true;
                            }
                            let start = Instant::now();
                            let mut out = Vec::new();
                            for (i, &p) in request.probes.iter().enumerate() {
                                if out.len() >= LIMIT || request.expired() {
                                    break;
                                }
                                if !allowed(p, input::latest(), request.tracking && i == 0) {
                                    continue;
                                }
                                if let Ok(cache) = &cache {
                                    let _ = probe(&client, cache, &request, p, &mut out);
                                }
                            }
                            if request.cancelled.load(Ordering::Acquire) {
                                if listening {
                                    let _ = client.RemoveAllEventHandlers();
                                    listening = false;
                                }
                                continue;
                            }
                            let _ = results.try_send((
                                request,
                                out,
                                start.elapsed().as_secs_f64() * 1000.,
                            ));
                        }
                        let _ = client.RemoveAllEventHandlers();
                    }
                    CoUninitialize();
                }
            })
            .ok()?;
        Some(Self {
            idle: false,
            preset: Preset::default(),
            last_ms: 0.,
            sequence: 0,
            last_poll: Instant::now(),
            tx,
            cancelled: Arc::default(),
            rx,
            last: None,
            next: Instant::now(),
            next_discovery: Instant::now(),
            since: Instant::now(),
            phase: 0,
        })
    }

    pub(super) fn clear(&mut self) {
        self.cancelled.store(true, Ordering::Release);
        self.cancelled = Arc::default();
        let _ = self.tx.try_send(None);
        self.since = Instant::now();
        self.next = self.since;
        self.next_discovery = self.since;
        self.last = None;
        self.last_ms = 0.;
    }

    pub(super) fn poll(
        &mut self,
        snapshot: &Snapshot,
        interest: Option<[i32; 2]>,
        held: bool,
    ) -> Vec<Surface> {
        let now = Instant::now();
        let mut sorted: Vec<_> = snapshot.windows.iter().chain(&snapshot.taskbars).collect();
        sorted.sort_unstable_by_key(|f| f.z_order);
        let owners: Vec<_> = sorted.iter().map(|f| f.id.clone()).collect();
        let frames: Vec<_> = sorted.into_iter().map(|f| f.bounds).collect();
        if let Ok(batch) = self.rx.try_recv()
            && !batch.0.cancelled.load(Ordering::Acquire)
        {
            self.last_ms = batch.2;
            self.sequence = self.sequence.wrapping_add(1);
            self.last = Some(batch);
        }
        let changed = self
            .last
            .as_ref()
            .is_some_and(|(req, _, _)| req.frames != frames || req.owners != owners);
        if (now >= self.next
            || ((changed || DIRTY.load(Ordering::Relaxed))
                && self.last_poll.elapsed() >= Duration::from_millis(95)))
            && (!snapshot.rapid || held)
            && let Some(b) = snapshot.overlay
        {
            DIRTY.store(false, Ordering::Relaxed);
            self.last_poll = now;
            let (delay, budget, max_probes) = match (self.preset, self.idle, interest.is_some()) {
                (Preset::Quality, _, true) => (65, 60, 9),
                (_, _, true) => (105, 50, 5),
                (_, true, _) => (325, 34, 4),
                (Preset::Eco, _, _) => (350, 36, 5),
                (Preset::Balanced, _, _) => (300, 65, 9),
                (Preset::Quality, _, _) => (185, 95, 16),
            };
            self.next = now + Duration::from_millis(delay);
            let targeted = interest.is_some() && (snapshot.rapid || now < self.next_discovery);
            let x = b.x + b.width / 2;
            let y = b.y + b.height * 36 / 80;
            // Probe just outside the transparent webview. Some providers
            // hit-test the entire overlay rectangle even in pass-through mode.
            let mut probes = vec![
                POINT { x: b.x - 3, y },
                POINT {
                    x: b.right() + 3,
                    y,
                },
                POINT { x, y: b.y - 3 },
                POINT {
                    x,
                    y: b.bottom() + 3,
                },
                POINT {
                    x: x - b.width / 4,
                    y,
                },
                POINT {
                    x: x + b.width / 4,
                    y,
                },
            ];
            if let Some([x, y]) = interest {
                probes.insert(0, POINT { x, y });
            }
            let mut cached = &[][..];
            // Revisit a bounded subset of discovered controls between the
            // wider discovery passes. Prefer the current target above.
            if let Some((req, previous, _)) = &self.last
                && req.owners == owners
                && req.current(snapshot, &frames, self.since)
            {
                cached = previous.as_slice();
                for item in previous.iter().rev().take(4) {
                    let b = item.bounds;
                    let point = POINT {
                        x: b.x + b.width / 2,
                        y: b.y + b.height / 2,
                    };
                    if !probes
                        .iter()
                        .any(|p| p.x.abs_diff(point.x) < 12 && p.y.abs_diff(point.y) < 12)
                    {
                        probes.push(point);
                    }
                }
            }
            let wide = !self.idle && interest.is_none() && self.phase.is_multiple_of(3);
            if wide {
                probes.truncate(3);
            }
            if wide && !snapshot.monitors.is_empty() {
                let m = snapshot.monitors[self.phase / 3 % snapshot.monitors.len()];
                let k = (self.phase / 3 % 11) as i32;
                for (a, b) in [(3, 5), (7, 5), (1 + k * 3 % 9, 1 + k * 7 % 9)] {
                    probes.push(POINT {
                        x: m.x + m.width * a / 10,
                        y: m.y + m.height * b / 10,
                    });
                }
                // Discover application chrome away from caption buttons.
                probes.push(POINT {
                    x: m.x + m.width * (k + 1) / 12,
                    y: m.y + 72,
                });
                probes.push(POINT {
                    x: m.x + 36,
                    y: m.y + m.height * (k + 1) / 12,
                });
                for frame in frames
                    .iter()
                    .filter(|f| f.width > 320 && f.height > 180)
                    .take(2)
                {
                    probes.push(POINT {
                        x: frame.right() - 9,
                        y: frame.y + frame.height / 2,
                    });
                }
                for bar in snapshot.taskbars.iter().take(2) {
                    let b = bar.bounds;
                    probes.push(POINT {
                        x: b.x
                            + if b.width > b.height {
                                b.width * (k + 1) / 12
                            } else {
                                b.width / 2
                            },
                        y: b.y
                            + if b.width > b.height {
                                b.height / 2
                            } else {
                                b.height * (k + 1) / 12
                            },
                    });
                }
            }
            // Keep the attached control first. Cycle the remaining broad
            // probes so a small budget still covers tabs, bars and icons.
            if wide && probes.len() > 3 {
                let shift = (self.phase / 3) % (probes.len() - 3);
                probes[3..].rotate_left(shift);
            }
            let pointer = input::latest();
            let mut selected = Vec::new();
            let limit = if targeted { 1 } else { probes.len() };
            for (i, p) in probes.into_iter().take(limit).enumerate() {
                let gripping = i == 0 && held;
                if snapshot.monitors.iter().any(|m| contains(*m, p))
                    && allowed(p, pointer, gripping)
                    && ((gripping && pointer.down) || !hovered_control(p, pointer, cached))
                    && !selected
                        .iter()
                        .any(|q: &POINT| q.x.abs_diff(p.x) < 12 && q.y.abs_diff(p.y) < 12)
                {
                    selected.push(p);
                    if selected.len() >= max_probes || snapshot.rapid {
                        break;
                    }
                }
            }
            self.phase = self.phase.wrapping_add(1);
            if !selected.is_empty() {
                let tracking = held
                    && selected
                        .first()
                        .is_some_and(|p| Some([p.x, p.y]) == interest);
                let submitted = self.tx.try_send(Some(Request {
                    cancelled: self.cancelled.clone(),
                    tracking,
                    budget: Duration::from_millis(budget),
                    time: now,
                    owners: owners.clone(),
                    frames: frames.clone(),
                    monitors: snapshot.monitors.clone(),
                    probes: selected,
                }));
                if submitted.is_ok() && !targeted {
                    self.next_discovery = now + discovery_interval(self.preset);
                }
            }
        }
        if let Some((req, surfaces, _)) = &self.last
            && req.owners == owners
            && req.time >= self.since
            && req.monitors == snapshot.monitors
        {
            if req.current(snapshot, &frames, self.since) {
                return surfaces.clone();
            }
            if req.time.elapsed() < TRANSLATION_TTL {
                return surfaces
                    .iter()
                    .filter_map(|s| req.translated(s, &frames))
                    .collect();
            }
        }
        Vec::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cached_wide_controls_are_skipped_even_beyond_the_pointer_halo() {
        let mut pointer = input::Sample::default();
        pointer.record((-5, 20), false, Duration::ZERO);
        let line = Surface {
            bounds: Bounds {
                x: -510,
                y: 15,
                width: 540,
                height: 16,
            },
            line: true,
            role: "line",
            runtime: None,
            parent: None,
        };
        let p = POINT { x: -400, y: 20 };
        assert!(allowed(p, pointer, false));
        assert!(hovered_control(p, pointer, std::slice::from_ref(&line)));
        assert!(!hovered_control(POINT { x: -400, y: 50 }, pointer, &[line]));
        assert!(!hovered_control(p, pointer, &[]));
    }

    #[test]
    fn suppress_hover_and_defer_discovery_during_a_sweep_but_keep_drag_tracking() {
        let mut pointer = input::Sample::default();
        let hover = POINT { x: -155, y: 20 };
        let far = POINT { x: -900, y: 333 };
        pointer.record((-160, 22), false, Duration::ZERO);
        assert!(!allowed(hover, pointer, false));
        assert!(allowed(far, pointer, false));
        pointer.record((-90, 25), false, Duration::from_millis(24));
        assert!(!allowed(far, pointer, false));
        assert!(allowed(far, pointer, true));
        assert!(!allowed(hover, pointer, true));
        pointer.down = true;
        assert!(!allowed(hover, pointer, false));
        assert!(allowed(hover, pointer, true));
    }

    #[test]
    #[ignore = "requires an interactive Windows session with accessible content"]
    fn live_geometry_probe() {
        // Read-only smoke test. Only the sampling location is supplied by
        // this harness. Every surface comes from the live worker.
        let mut worker = Worker::new().unwrap();
        let mut windows = 0;
        let mut peaks = [0; 4];
        let mut seen = std::collections::HashSet::new();
        let mut repeats = 0;
        let mut sample = 0;
        let mut total_ms = 0.;
        let mut titles = super::super::Captions::default();
        for _ in 0..36 {
            let mut snapshot = super::super::desktop(std::ptr::null_mut(), &mut titles);
            windows = windows.max(snapshot.windows.len());
            let m = snapshot.monitors.first().expect("no interactive monitor");
            snapshot.overlay = Some(Bounds {
                x: m.x + m.width / 2 - 80,
                y: m.y + m.height / 2 - 72,
                width: 160,
                height: 160,
            });
            let batch = worker.poll(&snapshot, None, false);
            if sample != worker.sequence {
                sample = worker.sequence;
                total_ms += worker.last_ms;
                let mut counts = [0; 4];
                let mut current = std::collections::HashSet::new();
                for surface in batch {
                    counts[0] += 1;
                    counts[1] += usize::from(surface.line);
                    counts[2] += usize::from(surface.parent.is_some());
                    if let Some(id) = surface.runtime {
                        counts[3] += 1;
                        current.insert(id);
                    }
                }
                repeats += seen.intersection(&current).count();
                seen = current;
                for (peak, count) in peaks.iter_mut().zip(counts) {
                    *peak = (*peak).max(count);
                }
            }
            thread::sleep(Duration::from_millis(67));
        }
        println!(
            "Mean UIA probe batch {:.2} ms",
            total_ms / f64::from(sample.max(1))
        );
        println!(
            "windows {windows}, batches {sample}, peak surfaces/lines/owned/identified {peaks:?}, recurring provider IDs {repeats}"
        );
        assert!(
            sample > 0 && peaks[0] > 0,
            "no accessible objects observed in this session"
        );
    }
    #[test]
    fn rejects_password_offscreen_and_own_controls() {
        assert!(!eligible(123, true, false));
        assert!(!eligible(123, false, true));
        assert!(!eligible(std::process::id() as i32, false, false));
        assert!(eligible(1, false, false));
    }

    #[test]
    fn in_flight_translation_rejects_resize_and_new_occlusion() {
        let screen = Bounds {
            x: -900,
            y: 0,
            width: 900,
            height: 700,
        };
        let front = Bounds {
            x: -860,
            y: 0,
            width: 60,
            height: 600,
        };
        let owner = Bounds {
            x: -700,
            y: 15,
            width: 500,
            height: 400,
        };
        let req = Request {
            cancelled: Arc::default(),
            tracking: false,
            budget: Duration::from_millis(60),
            time: Instant::now(),
            frames: vec![front, owner],
            owners: vec!["a".into(), "b".into()],
            monitors: vec![screen],
            probes: vec![],
        };
        let line = Surface {
            bounds: Bounds {
                x: -690,
                y: 55,
                width: 110,
                height: 17,
            },
            role: "line",
            runtime: None,
            line: true,
            parent: Some("b".into()),
        };
        let moved = Bounds { x: -740, ..owner };
        assert_eq!(
            req.translated(&line, &[front, moved]).unwrap().bounds.x,
            -730
        );
        assert!(
            req.translated(
                &line,
                &[
                    front,
                    Bounds {
                        width: 300,
                        ..owner
                    }
                ]
            )
            .is_none()
        );
        assert!(
            req.translated(&line, &[Bounds { x: -750, ..front }, moved])
                .is_none()
        );
    }

    #[test]
    fn invalidates_late_and_reordered_results_even_after_resume() {
        let a = Bounds {
            x: -80,
            y: 20,
            width: 50,
            height: 50,
        };
        let b = Bounds { x: -70, ..a };
        let now = Instant::now();
        let snapshot = Snapshot {
            monitors: vec![a],
            ..Default::default()
        };
        let mut req = Request {
            cancelled: Arc::default(),
            tracking: false,
            budget: Duration::from_millis(60),
            owners: vec![],
            time: now,
            frames: vec![a, b],
            monitors: snapshot.monitors.clone(),
            probes: vec![],
        };
        assert!(req.current(&snapshot, &[a, b], now));
        assert!(!req.current(&snapshot, &[b, a], now));
        assert!(!req.current(&snapshot, &[a, b], now + Duration::from_millis(1)));
        assert!(!req.current(&Snapshot::default(), &[a, b], now));
        req.time = now - TTL;
        assert!(!req.current(&snapshot, &[a, b], req.time));
    }

    #[test]
    fn clips_lines_to_visible_owner_and_rejects_occluded_or_duplicate_geometry() {
        let screen = Bounds {
            x: -800,
            y: 0,
            width: 800,
            height: 600,
        };
        let front = Bounds {
            x: -780,
            y: 0,
            width: 200,
            height: 100,
        };
        let req = Request {
            cancelled: Arc::default(),
            tracking: false,
            budget: Duration::from_millis(60),
            owners: vec![],
            time: Instant::now(),
            frames: vec![front, screen],
            monitors: vec![screen],
            probes: vec![],
        };
        let p = POINT { x: -220, y: 40 };
        let mut out = vec![];
        let rect = Bounds {
            x: -900,
            y: 60,
            width: 800,
            height: 16,
        };
        req.push(p, rect, "line", &None, &mut out);
        assert!(out.is_empty());
        for _ in 0..2 {
            req.push(p, Bounds { y: 120, ..rect }, "line", &None, &mut out);
        }
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].bounds.x, -800);
        assert_eq!(out[0].bounds.width, 700);
    }
}
