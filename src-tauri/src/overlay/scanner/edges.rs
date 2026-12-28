use super::{Bounds, Frame};
use serde::Serialize;
use windows_sys::Win32::Foundation::RECT;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Side {
    Left,
    Right,
    Top,
    Bottom,
}

#[derive(Debug, Serialize)]
pub struct Span {
    pub side: Side,
    pub line: i32,
    pub start: i32,
    pub end: i32,
    pub title: bool,
}

impl Span {
    fn expose(self, covers: &[Bounds], exposed: &mut Vec<Span>) {
        let horizontal = matches!(self.side, Side::Top | Side::Bottom);
        // Test the pixel just inside a border. Merely touching an edge
        // from the outside must not conceal it.
        let pixel = if matches!(self.side, Side::Bottom | Side::Right) {
            self.line.saturating_sub(1)
        } else {
            self.line
        };
        let mut spans = vec![(self.start, self.end)];
        for cover in covers {
            let (near, far, a, b) = if horizontal {
                (cover.y, cover.bottom(), cover.x, cover.right())
            } else {
                (cover.x, cover.right(), cover.y, cover.bottom())
            };
            if pixel < near || pixel >= far || b <= self.start || a >= self.end {
                continue;
            }
            let mut next = Vec::new();
            for (lo, hi) in spans {
                if lo < a {
                    next.push((lo, hi.min(a)));
                }
                if hi > b {
                    next.push((lo.max(b), hi));
                }
            }
            if next.is_empty() {
                return;
            }
            spans = next;
        }
        for (start, end) in spans {
            if start < end {
                exposed.push(Span { start, end, ..self });
            }
        }
    }
}

/// Pure geometry pass, in front-to-back order across applications and shell bars.
pub(super) fn resolve<'a>(frames: impl Iterator<Item = &'a mut Frame>) {
    let mut frames: Vec<_> = frames.collect();
    frames.sort_unstable_by_key(|frame| frame.z_order);
    let mut covers = Vec::new();
    for frame in frames {
        frame.edges.clear();
        let b = frame.bounds;
        for (side, line, start, end) in [
            (Side::Top, b.y, b.x, b.right()),
            (Side::Left, b.x, b.y, b.bottom()),
            (Side::Right, b.right(), b.y, b.bottom()),
            (Side::Bottom, b.bottom(), b.x, b.right()),
        ] {
            Span {
                side,
                line,
                start,
                end,
                title: false,
            }
            .expose(&covers, &mut frame.edges);
        }
        if let Some(title) = frame.title {
            let line = title.bottom.saturating_sub(1);
            if line > b.y && line < b.bottom() && title.top < title.bottom {
                Span {
                    side: Side::Top,
                    line,
                    start: title.left.max(b.x),
                    end: title.right.min(b.right()),
                    title: true,
                }
                .expose(&covers, &mut frame.edges);
            }
        }
        covers.push(b);
    }
}

/// Pick the inward-facing edge of the shell bar on this monitor. Exclude
/// bars on an adjacent monitor even when the two monitors share an edge.
pub(super) fn dock(area: RECT, monitor: RECT, bars: &[Frame]) -> Option<Side> {
    bars.iter().find_map(|frame| {
        let b = frame.bounds;
        if b.right() <= monitor.left
            || b.x >= monitor.right
            || b.bottom() <= monitor.top
            || b.y >= monitor.bottom
        {
            return None;
        }
        let (gap, side) = if b.width >= b.height {
            if b.y < monitor.top.midpoint(monitor.bottom) {
                (b.bottom().abs_diff(area.top), Side::Top)
            } else {
                (b.y.abs_diff(area.bottom), Side::Bottom)
            }
        } else if b.x < monitor.left.midpoint(monitor.right) {
            (b.right().abs_diff(area.left), Side::Left)
        } else {
            (b.x.abs_diff(area.right), Side::Right)
        };
        (gap <= 4).then_some(side)
    })
}

// Sprite body at (40,36) on an 80-pixel grid, with a 9-pixel radius.
// Match the solver's grip offset in physical pixels, including fractional DPI.
pub(super) fn spawn(area: RECT, side: Side, w: i32, h: i32) -> (i32, i32) {
    let grip = (1.86 * 9.0 * f64::from(w) / 80.0).round() as i32;
    let mut x = area.left.midpoint(area.right);
    let mut y = area.top.midpoint(area.bottom);
    match side {
        Side::Left => x = area.left + grip,
        Side::Right => x = area.right - grip,
        Side::Top => y = area.top + grip,
        Side::Bottom => y = area.bottom - grip,
    }
    (x - w / 2, y - (f64::from(h) * 36.0 / 80.0).round() as i32)
}

#[cfg(test)]
mod tests {
    use super::super::Snapshot;
    use super::*;

    #[test]
    fn splits_frames_and_title_bars_by_global_order() {
        let mut s = Snapshot::default();
        s.push(
            RECT {
                left: -40,
                top: 0,
                right: 10,
                bottom: 150,
            },
            true,
        );
        s.push(
            RECT {
                left: -100,
                top: 10,
                right: 50,
                bottom: 150,
            },
            false,
        );
        s.windows[0].title = Some(RECT {
            left: -95,
            top: 10,
            right: 45,
            bottom: 32,
        });
        s.push(
            RECT {
                left: -30,
                top: 12,
                right: 0,
                bottom: 100,
            },
            false,
        );
        resolve(s.windows.iter_mut().chain(&mut s.taskbars));
        let top: Vec<_> = s.windows[0]
            .edges
            .iter()
            .filter(|e| e.side == Side::Top)
            .map(|e| (e.line, e.start, e.end))
            .collect();
        assert_eq!(
            top,
            [(10, -100, -40), (10, 10, 50), (31, -95, -40), (31, 10, 45)]
        );
        assert!(s.windows[1].edges.is_empty());
    }

    #[test]
    fn locates_all_four_docks_and_ignores_adjacent_displays() {
        let monitor = RECT {
            left: -1200,
            top: -100,
            right: 0,
            bottom: 700,
        };
        for (side, bar, work, position) in [
            (
                Side::Bottom,
                RECT {
                    top: 650,
                    ..monitor
                },
                RECT {
                    bottom: 650,
                    ..monitor
                },
                (-680, 545),
            ),
            (
                Side::Top,
                RECT {
                    bottom: -50,
                    ..monitor
                },
                RECT {
                    top: -50,
                    ..monitor
                },
                (-680, -89),
            ),
            (
                Side::Left,
                RECT {
                    right: -1150,
                    ..monitor
                },
                RECT {
                    left: -1150,
                    ..monitor
                },
                (-1197, 228),
            ),
            (
                Side::Right,
                RECT {
                    left: -50,
                    ..monitor
                },
                RECT {
                    right: -50,
                    ..monitor
                },
                (-163, 228),
            ),
        ] {
            let mut s = Snapshot::default();
            s.push(
                RECT {
                    left: 0,
                    top: 650,
                    right: 1200,
                    bottom: 700,
                },
                true,
            );
            assert_eq!(dock(work, monitor, &s.taskbars), None);
            s.push(bar, true);
            assert_eq!(dock(work, monitor, &s.taskbars), Some(side));
            assert_eq!(spawn(work, side, 160, 160), position);
        }
    }
}
