use super::{Foothold, Origin, SIZE, Terrain};
use std::hash::{DefaultHasher, Hasher};

#[cfg(test)]
mod tests;

pub(super) const TILE: usize = 8;
const SIDE: usize = SIZE / TILE;
const STABLE: u8 = 3;
const HORIZONTAL: u8 = 1;
const VERTICAL: u8 = 2;
const BLOCKED: u8 = 4;

#[derive(Default, Clone, Copy)]
struct Tile {
    means: [u8; 4],
    age: u8,
}

#[derive(Default)]
pub(super) struct Analyzer {
    // Only coarse luminance statistics survive a call. Index by physical
    // location, so walking across a still paragraph does not reset every tile.
    previous: Vec<Tile>,
    scratch: Vec<Tile>,
    gray: Vec<u8>,
    edges: Vec<u8>,
    fingerprint: Option<u64>,
    repeats: u8,
    stable_result: Option<Terrain>,
    origin: Option<Origin>,
}

impl Analyzer {
    fn stability(&mut self, origin: Origin, gray: &[u8]) {
        let tile = TILE as i32;
        let mut next = std::mem::take(&mut self.scratch);
        next.resize(SIDE * SIDE, Tile::default());
        let shift = self.origin.and_then(|(x, y)| {
            let (dx, dy) = (origin.0.checked_sub(x)?, origin.1.checked_sub(y)?);
            (dx % tile == 0 && dy % tile == 0).then_some((dx / tile, dy / tile))
        });
        for (i, cell) in next.iter_mut().enumerate() {
            let (col, row) = (i % SIDE, i / SIDE);
            let mut sums = [0u16; 4];
            for y in 0..TILE {
                let start = (row * TILE + y) * SIZE + col * TILE;
                for (x, value) in gray[start..start + TILE].iter().enumerate() {
                    sums[y / 4 * 2 + x / 4] += u16::from(*value);
                }
            }
            cell.means = sums.map(|v| (v / 16) as u8);
            cell.age = 1;
            if let Some((dx, dy)) = shift {
                let (x, y) = (col as i32 + dx, row as i32 + dy);
                if (0..SIDE as i32).contains(&x) && (0..SIDE as i32).contains(&y) {
                    let previous = self.previous[y as usize * SIDE + x as usize];
                    if cell
                        .means
                        .iter()
                        .zip(previous.means)
                        .all(|(a, b)| a.abs_diff(b) <= 8)
                    {
                        cell.age = previous.age.saturating_add(1);
                    }
                }
            }
        }
        self.scratch = std::mem::replace(&mut self.previous, next);
        self.origin = Some(origin);
    }

    pub(super) fn unchanged(&self, origin: Origin) -> Option<Terrain> {
        if self.origin == Some(origin) {
            self.stable_result.clone()
        } else {
            None
        }
    }

    pub(super) fn analyze(&mut self, origin: Origin, bgra: &[u8], pitch: usize) -> Terrain {
        // Repeated frames must still earn the normal three stability samples.
        // Exclude GPU row padding and keep only a fingerprint and geometry.
        let mut hash = DefaultHasher::new();
        for row in bgra.chunks(pitch).take(SIZE) {
            hash.write(&row[..SIZE * 4]);
        }
        let key = hash.finish();
        if self.origin == Some(origin) && self.fingerprint == Some(key) {
            if let Some(result) = &self.stable_result {
                return result.clone();
            }
            self.repeats = self.repeats.saturating_add(1);
        } else {
            self.fingerprint = Some(key);
            self.repeats = 1;
            self.stable_result = None;
        }
        let mut gray = std::mem::take(&mut self.gray);
        gray.clear();
        gray.reserve(SIZE * SIZE);
        let result = self.process(origin, bgra, pitch, &mut gray);
        gray.fill(0);
        self.gray = gray;
        if self.repeats >= STABLE {
            self.stable_result = Some(result.clone());
        }
        result
    }

    fn process(
        &mut self,
        origin: Origin,
        bgra: &[u8],
        pitch: usize,
        gray: &mut Vec<u8>,
    ) -> Terrain {
        let mut sum = [0u32; 3];
        for row in bgra.chunks(pitch).take(SIZE) {
            for &[b, g, r, _] in row[..SIZE * 4].as_chunks::<4>().0 {
                let [r, g, b] = [r, g, b].map(u32::from);
                gray.push(((77 * r + 150 * g + 29 * b + 128) >> 8) as u8);
                sum[0] += r;
                sum[1] += g;
                sum[2] += b;
            }
        }
        self.stability(origin, gray);
        let features = super::components::extract(gray, origin);
        let rgb = sum.map(|v| (v / (SIZE * SIZE) as u32) as u8);
        if !self.previous.iter().any(|cell| cell.age >= STABLE) {
            return Terrain {
                features,
                sample: None,
                rgb,
                footholds: vec![],
            };
        }

        let edges = &mut self.edges;
        edges.resize(SIZE * SIZE, 0);
        let stable = |x: usize, y: usize| self.previous[y / TILE * SIDE + x / TILE].age >= STABLE;
        for y in 1..SIZE - 1 {
            for x in 1..SIZE - 1 {
                let i = y * SIZE + x;
                // A changing tile is a hard break. Never join across it as
                // though it were the space between two glyphs.
                if !stable(x, y) {
                    edges[i] = BLOCKED;
                    continue;
                }
                let direction = sobel(gray, i);
                edges[i] = match direction {
                    HORIZONTAL if stable(x, y - 1) && stable(x, y + 1) => HORIZONTAL,
                    VERTICAL if stable(x - 1, y) && stable(x + 1, y) => VERTICAL,
                    _ => 0,
                };
            }
        }
        Terrain {
            features,
            sample: None,
            rgb,
            footholds: group(edges, origin),
        }
    }
}

// Signed 3x3 Sobel gradients. Use magnitudes for both light and dark themes.
fn sobel(gray: &[u8], i: usize) -> u8 {
    let [a, b, c, d, f, g, h, j] = [
        i - SIZE - 1,
        i - SIZE,
        i - SIZE + 1,
        i - 1,
        i + 1,
        i + SIZE - 1,
        i + SIZE,
        i + SIZE + 1,
    ]
    .map(|p| i16::from(gray[p]));
    let contrast = (a - j)
        .abs()
        .max((b - h).abs())
        .max((c - g).abs())
        .max((d - f).abs());
    if contrast < 32 {
        return 0;
    }
    let gx = (c + 2 * f + j - a - 2 * d - g).abs();
    let gy = (g + 2 * h + j - a - 2 * b - c).abs();
    if gy >= 112 && gy >= gx {
        HORIZONTAL
    } else if gx >= 112 && gx > gy {
        VERTICAL
    } else {
        0
    }
}

#[derive(Clone, Copy)]
struct Run {
    vertical: bool,
    line: usize,
    start: usize,
    end: usize,
    hits: usize,
}

fn group(edges: &[u8], origin: Origin) -> Vec<Foothold> {
    let mut candidates = Vec::new();
    // Baselines may have gaps between letters and words. Scrollbar and
    // table rulings require much more continuous vertical evidence.
    for (axis, gap, min_span) in [(HORIZONTAL, 10, 32), (VERTICAL, 2, 40)] {
        let vertical = axis == VERTICAL;
        for line in 1..SIZE - 1 {
            let (mut start, mut end, mut hits) = (0, 0, 0);
            for p in 1..SIZE {
                let sample = edges[if vertical {
                    p * SIZE + line
                } else {
                    line * SIZE + p
                }];
                if sample == axis {
                    if hits == 0 {
                        start = p;
                    }
                    hits += 1;
                    end = p + 1;
                } else if hits > 0 && (p == SIZE - 1 || sample == BLOCKED || p - end >= gap) {
                    let length = end - start;
                    if length >= min_span && hits * 4 >= length * if vertical { 3 } else { 1 } {
                        candidates.push(Run {
                            vertical,
                            line,
                            hits,
                            start: if start == 1 { 0 } else { start },
                            end: if end == SIZE - 1 { SIZE } else { end },
                        });
                    }
                    hits = 0;
                }
            }
        }
    }
    // Suppress the paired Sobel ridges around a stroke. Break ties toward
    // the lower row, which gives a consistent line on step edges.
    candidates.sort_unstable_by_key(|r| {
        (
            std::cmp::Reverse(r.hits),
            std::cmp::Reverse(r.line),
            r.start,
        )
    });
    let mut selected: Vec<Run> = Vec::new();
    let mut verticals = 0;
    for run in candidates {
        if run.vertical && verticals >= 4 {
            continue;
        }
        if selected.iter().any(|s| {
            s.vertical == run.vertical
                && s.line.abs_diff(run.line) < 8
                && s.start < run.end
                && run.start < s.end
        }) {
            continue;
        }
        selected.push(run);
        if run.vertical {
            verticals += 1;
        }
        if selected.len() == 16 {
            break;
        }
    }
    selected.sort_unstable_by_key(|s| (s.vertical, s.line, s.start));
    selected
        .into_iter()
        .map(|s| {
            let (x, y) = if s.vertical {
                (s.line, s.start)
            } else {
                (s.start, s.line)
            };
            let length = (s.end - s.start) as i32;
            Foothold {
                x: origin.0 + x as i32,
                y: origin.1 + y as i32,
                width: if s.vertical { 0 } else { length },
                height: if s.vertical { Some(length) } else { None },
            }
        })
        .collect()
}
