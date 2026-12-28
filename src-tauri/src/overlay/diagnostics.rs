//! Session-only isolation switches. Counters contain no positions, IDs or content.
use serde::Serialize;
use std::sync::atomic::{AtomicU64, Ordering};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostics {
    pub pass_through: bool,
    pub no_cursor: bool,
    pub no_move: bool,
    pub no_uia: bool,
    pub no_capture: bool,
    pub no_scan: bool,
}

impl Diagnostics {
    pub const OFF: Self = Self {
        pass_through: false,
        no_cursor: false,
        no_move: false,
        no_uia: false,
        no_capture: false,
        no_scan: false,
    };
    pub fn capture_allowed(self, consent: bool) -> bool {
        consent && !self.no_scan && !self.no_capture
    }

    pub fn interactive(self) -> bool {
        !self.pass_through && !self.no_cursor
    }
}

pub static POLLS: AtomicU64 = AtomicU64::new(0);
pub static BUTTONS: AtomicU64 = AtomicU64::new(0);
pub static HITS: AtomicU64 = AtomicU64::new(0);
pub static STYLES: AtomicU64 = AtomicU64::new(0);
pub static REGIONS: AtomicU64 = AtomicU64::new(0);
pub static MOVES: AtomicU64 = AtomicU64::new(0);
pub static MOVE_IPC: AtomicU64 = AtomicU64::new(0);
pub static MASK_IPC: AtomicU64 = AtomicU64::new(0);
pub static HINTS: AtomicU64 = AtomicU64::new(0);
pub static SCANS: AtomicU64 = AtomicU64::new(0);
pub static TITLES: AtomicU64 = AtomicU64::new(0);
pub static PROBES: AtomicU64 = AtomicU64::new(0);
pub static CAPTURES: AtomicU64 = AtomicU64::new(0);

pub fn count(counter: &AtomicU64) {
    counter.fetch_add(1, Ordering::Relaxed);
}

// Read on demand, including when all workers are asleep. No reporting timer.
#[tauri::command]
pub fn overlay_activity() -> serde_json::Value {
    let read = |c: &AtomicU64| c.load(Ordering::Relaxed);
    serde_json::json!({
        "polls":read(&POLLS), "buttons":read(&BUTTONS), "hits":read(&HITS),
        "styles":read(&STYLES), "regions":read(&REGIONS), "moves":read(&MOVES),
        "moveIpc":read(&MOVE_IPC), "maskIpc":read(&MASK_IPC), "hints":read(&HINTS),
        "scans":read(&SCANS), "titles":read(&TITLES), "probes":read(&PROBES),
        "captures":read(&CAPTURES)
    })
}
