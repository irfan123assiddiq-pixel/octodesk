use serde::Deserialize;

/// Circle and viewport in CSS pixels, from the same frame as the Canvas draw.
#[derive(Clone, Deserialize)]
pub struct CanvasCircle {
    x: f64,
    y: f64,
    radius: f64,
    width: f64,
    height: f64,
    // Three 32-bit words per row, including transparent padding. Absent in test circle mode.
    pub(super) rows: Option<Vec<u64>>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Hitbox {
    pub x: f64,
    pub y: f64,
    pub radius: f64,
    pub sprite: bool,
}

impl CanvasCircle {
    pub(super) fn physical(&self, width: i32, height: i32) -> Option<Hitbox> {
        if width <= 0 || height <= 0 || self.width <= 0.0 || self.height <= 0.0 {
            return None;
        }
        let sx = f64::from(width) / self.width;
        let sy = f64::from(height) / self.height;
        let x = self.x * sx;
        let y = self.y * sy;
        let radius = self.radius * sx.min(sy);
        // A malformed or empty frame must never capture the whole window.
        (radius > 0.0
            && x >= radius
            && y >= radius
            && x + radius <= f64::from(width)
            && y + radius <= f64::from(height))
        .then_some(Hitbox {
            x,
            y,
            radius,
            sprite: self.rows.is_some(),
        })
    }
}

impl Hitbox {
    /// Both the cursor and the frameless window origin are physical screen
    /// coordinates. Subtract before testing, including on negative monitors.
    pub(super) fn contains(
        self,
        cursor: (i32, i32),
        origin: (i32, i32),
        rows: Option<&[u64]>,
    ) -> bool {
        if let Some(rows) = rows {
            let n = 80;
            let col = ((f64::from(cursor.0 - origin.0) + 0.5) * 40.0 / self.x).floor() as i32;
            let row = ((f64::from(cursor.1 - origin.1) + 0.5) * 40.0 / self.y).floor() as i32;
            return rows.len() == 240
                && (0..n).contains(&col)
                && (0..n).contains(&row)
                && rows[(row * 3 + col / 32) as usize] & (1u64 << (col % 32)) != 0;
        }
        let dx = f64::from(cursor.0) - f64::from(origin.0) - self.x;
        let dy = f64::from(cursor.1) - f64::from(origin.1) - self.y;
        dx * dx + dy * dy <= self.radius * self.radius
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CIRCLE: CanvasCircle = CanvasCircle {
        rows: None,
        x: 40.0,
        y: 40.0,
        radius: 36.0,
        width: 80.0,
        height: 80.0,
    };

    #[test]
    fn only_the_circle_including_its_boundary_is_interactive() {
        let hit = CIRCLE.physical(80, 80).unwrap();
        assert!(hit.contains((40, 40), (0, 0), None));
        assert!(hit.contains((4, 40), (0, 0), None));
        assert!(!hit.contains((3, 40), (0, 0), None));
        assert!(!hit.contains((10, 10), (0, 0), None));
        assert!(!hit.contains((81, 40), (0, 0), None));
    }

    #[test]
    fn sprite_gaps_are_transparent_at_negative_origins() {
        let mut rows = [0; 240];
        rows[12 * 3 + 2] = 1 << 9;
        let hit = CIRCLE.physical(160, 160).unwrap();
        assert!(hit.contains((46, 24), (-100, 0), Some(&rows)));
        assert!(!hit.contains((44, 24), (-100, 0), Some(&rows)));
        assert!(!hit.contains((46, 26), (-100, 0), Some(&rows)));
    }

    #[test]
    fn physical_offsets_work_at_fractional_dpi_and_negative_origins() {
        let origin = (-1450, -300);
        for (size, radius) in [(80, 36), (100, 45), (120, 54), (160, 72)] {
            let hit = CIRCLE.physical(size, size).unwrap();
            let x = origin.0 + size / 2;
            let y = origin.1 + size / 2;
            assert!(hit.contains((x + radius, y), origin, None));
            assert!(!hit.contains((x + radius + 1, y), origin, None));
            assert!(hit.contains((x, y - radius), origin, None));
            assert!(!hit.contains((x, y - radius - 1), origin, None));
        }
    }

    #[test]
    fn empty_and_invalid_geometry_is_ignored() {
        assert!(CIRCLE.physical(0, 80).is_none());
        for radius in [-1.0, 0.0, 50.0, f64::NAN] {
            assert!(CanvasCircle { radius, ..CIRCLE }.physical(80, 80).is_none());
        }
    }
}
