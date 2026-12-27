//! Bounded edge components. Keep only shape measurements and eight outer
//! contour points. No character recognition or pixel buffers leave the call.
use super::{Origin, SIZE};
use serde::Serialize;

#[derive(Clone, Serialize)]
pub(super) struct Feature {
    bounds: Box2,
    role: &'static str,
    shape: u32,
    contour: Vec<[i32; 2]>,
}

#[derive(Clone, Copy, Serialize)]
struct Box2 {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

struct Component {
    left: usize,
    top: usize,
    right: usize,
    bottom: usize,
    points: [[i32; 2]; 8],
    count: usize,
    parts: usize,
}

impl Component {
    fn new(x: usize, y: usize) -> Self {
        Self {
            left: x,
            top: y,
            right: x,
            bottom: y,
            points: [[x as i32, y as i32]; 8],
            count: 0,
            parts: 1,
        }
    }

    fn include(&mut self, x: usize, y: usize) {
        self.left = self.left.min(x);
        self.top = self.top.min(y);
        self.right = self.right.max(x);
        self.bottom = self.bottom.max(y);
        self.count += 1;
        let (x, y) = (x as i32, y as i32);
        for (p, (a, b)) in self.points.iter_mut().zip([
            (0, -1),
            (1, -1),
            (1, 0),
            (1, 1),
            (0, 1),
            (-1, 1),
            (-1, 0),
            (-1, -1),
        ]) {
            if a * x + b * y > a * p[0] + b * p[1] {
                *p = [x, y];
            }
        }
    }

    fn merge(&mut self, c: &Self) {
        let count = self.count + c.count;
        for [x, y] in c.points {
            self.include(x as usize, y as usize)
        }
        self.count = count;
        self.parts += c.parts;
    }

    fn feature(self, (ox, oy): Origin) -> Feature {
        let (w, h) = (self.right - self.left + 1, self.bottom - self.top + 1);
        let role = if self.parts > 1 {
            "word"
        } else if w > 6 * h || h > 6 * w {
            "divider"
        } else if self.count >= 3 * (w + h) && self.count <= 5 * (w + h) && w > h {
            "rectangle"
        } else if w.max(h) <= 68 {
            "icon"
        } else {
            "contour"
        };
        // Translation invariant, coarse shape cue. Multiple identical
        // descriptors are disambiguated by motion and parent in the tracker.
        let shape = (self.parts as u32) << 16 | (self.count * 32 / (w * h)) as u32;
        Feature {
            role,
            shape,
            bounds: Box2 {
                x: ox + self.left as i32,
                y: oy + self.top as i32,
                width: w as i32,
                height: h as i32,
            },
            contour: self
                .points
                .into_iter()
                .map(|[x, y]| [ox + x, oy + y])
                .collect(),
        }
    }
}

pub(super) fn extract(gray: &[u8], origin: Origin) -> Vec<Feature> {
    const BLOCK: usize = 16;
    let mut mask = vec![false; SIZE * SIZE];
    // Local contrast threshold, symmetric under light/dark inversion.
    for y in (0..SIZE).step_by(BLOCK) {
        for x in (0..SIZE).step_by(BLOCK) {
            let (mut min, mut max) = (255, 0);
            for row in y..y + BLOCK {
                for &p in &gray[row * SIZE + x..row * SIZE + x + BLOCK] {
                    min = min.min(p);
                    max = max.max(p);
                }
            }
            let threshold = 32.max((max - min) / 4);
            for row in y.max(1)..(y + BLOCK).min(SIZE - 1) {
                for col in x.max(1)..(x + BLOCK).min(SIZE - 1) {
                    let i = row * SIZE + col;
                    mask[i] = gray[i - 1]
                        .abs_diff(gray[i + 1])
                        .max(gray[i - SIZE].abs_diff(gray[i + SIZE]))
                        >= threshold;
                }
            }
        }
    }
    let mut stack = Vec::new();
    let mut components = Vec::new();
    for start in 0..mask.len() {
        if !mask[start] {
            continue;
        }
        let mut c = Component::new(start % SIZE, start / SIZE);
        stack.push(start);
        mask[start] = false;
        while let Some(i) = stack.pop() {
            c.include(i % SIZE, i / SIZE);
            // The one-pixel border stays clear, so all neighbours exist.
            for j in [
                i - SIZE - 1,
                i - SIZE,
                i - SIZE + 1,
                i - 1,
                i + 1,
                i + SIZE - 1,
                i + SIZE,
                i + SIZE + 1,
            ] {
                if mask[j] {
                    mask[j] = false;
                    stack.push(j);
                }
            }
        }
        if c.count >= 8 && c.left > 1 && c.top > 1 && c.right < SIZE - 2 && c.bottom < SIZE - 2 {
            components.push(c);
            if components.len() == 384 {
                break;
            }
        }
    }
    components.sort_unstable_by_key(|c| c.left);
    let mut groups: Vec<Component> = Vec::new();
    for c in components {
        let h = c.bottom - c.top + 1;
        if (4..=30).contains(&h)
            && c.right - c.left < 25
            && let Some(g) = groups.iter_mut().rev().take(32).find(|g| {
                g.bottom.abs_diff(c.bottom) <= 3
                    && g.bottom - g.top < 32
                    && g.right <= c.left
                    && c.left - g.right <= 5
                    && (g.parts > 1 || g.right - g.left < 25)
            })
        {
            g.merge(&c);
        } else {
            groups.push(c);
        }
    }
    groups.retain(|g| g.parts >= 2 || g.right - g.left >= 11 || g.bottom - g.top >= 15);
    groups.sort_unstable_by_key(|g| {
        g.left.midpoint(g.right).abs_diff(SIZE / 2) + g.top.midpoint(g.bottom).abs_diff(SIZE / 2)
    });
    groups
        .into_iter()
        .take(20)
        .map(|g| g.feature(origin))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn words_and_contours_translate_in_dark_and_light_modes() {
        for paper in [0, 255] {
            let mut image = vec![paper; SIZE * SIZE];
            for x in [22, 30, 38, 60, 68, 76] {
                for y in 60..70 {
                    image[y * SIZE + x..y * SIZE + x + 4].fill(255 - paper);
                }
            }
            for y in 120..144 {
                image[y * SIZE + 80..y * SIZE + 150].fill(255 - paper);
            }
            let a = extract(&image, (-600, 10));
            let b = extract(&image, (-600, 3));
            assert_eq!(a.iter().filter(|f| f.role == "word").count(), 2);
            assert!(a.iter().any(|f| f.role == "rectangle"));
            for (old, new) in a.iter().zip(b.iter()) {
                assert_eq!(old.shape, new.shape);
                assert_eq!(old.bounds.y - new.bounds.y, 7);
                assert!(old.contour.iter().all(|p| p[0] < 0));
            }
        }
    }
}
