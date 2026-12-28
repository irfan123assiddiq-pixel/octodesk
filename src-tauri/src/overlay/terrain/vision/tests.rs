use super::*;

const PITCH: usize = SIZE * 4 + 16;

fn rect(image: &mut [u8], x: usize, y: usize, w: usize, h: usize, value: u8) {
    for row in image.chunks_mut(PITCH).skip(y).take(h) {
        row[x * 4..(x + w) * 4].fill(value);
    }
}

#[test]
fn cache_waits_for_stability_and_invalidates_on_motion_or_change() {
    let mut a = Analyzer::default();
    let mut image = vec![0; SIZE * PITCH];
    strokes(&mut image, 96, 240);
    for _ in 0..2 {
        a.analyze((0, 0), &image, PITCH);
        assert!(a.unchanged((0, 0)).is_none());
    }
    let t = a.analyze((0, 0), &image, PITCH);
    assert!(!t.footholds.is_empty());
    assert!(a.unchanged((0, 0)).is_some());
    assert!(a.unchanged((8, 0)).is_none());
    image.fill(0);
    assert!(a.analyze((0, 0), &image, PITCH).footholds.is_empty());
    assert!(a.unchanged((0, 0)).is_none());
}

fn stable(image: &[u8]) -> Terrain {
    let mut a = Analyzer::default();
    for _ in 0..2 {
        assert!(a.analyze((0, 0), image, PITCH).footholds.is_empty());
    }
    a.analyze((0, 0), image, PITCH)
}

// Disconnected strokes with irregular heights and word gaps, no text.
fn strokes(image: &mut [u8], baseline: usize, ink: u8) {
    for col in 0..21 {
        let height = 4 + col % 5;
        let left = 16 + col * 8 + col / 5 * 4;
        rect(image, left, baseline - height, 4 + col % 2, height, ink);
    }
}

#[test]
fn groups_broken_light_and_dark_baselines_in_separate_rows() {
    for (paper, ink) in [(245, 16), (12, 235)] {
        let mut image = vec![paper; PITCH * SIZE];
        for y in [68, 86, 110] {
            strokes(&mut image, y, ink);
        }
        let t = stable(&image);
        for y in [68, 86, 110] {
            assert!(t.footholds.iter().any(|e| e.y == y && e.width > 160));
        }
    }
}

#[test]
fn detects_thin_table_rules_buttons_and_scrollbar_sides() {
    let mut image = vec![0; PITCH * SIZE];
    rect(&mut image, 10, 40, 186, 1, 140);
    rect(&mut image, 45, 75, 117, 28, 180);
    rect(&mut image, 229, 20, 10, 190, 235);
    let t = stable(&image);
    assert!(
        t.footholds
            .iter()
            .any(|e| e.y.abs_diff(40) <= 1 && e.width > 180)
    );
    for y in [75, 103] {
        assert!(
            t.footholds
                .iter()
                .any(|e| e.y.abs_diff(y) <= 1 && e.width > 110)
        );
    }
    assert!(
        t.footholds
            .iter()
            .any(|e| e.x.abs_diff(229) <= 1 && e.height.unwrap_or(0) > 180)
    );
}

#[test]
fn low_contrast_and_colored_padding_are_ignored() {
    let mut image = vec![55; PITCH * SIZE];
    rect(&mut image, 0, 0, SIZE, 128, 74);
    for row in image.chunks_mut(PITCH) {
        row[SIZE * 4..].fill(255);
    }
    assert!(stable(&image).footholds.is_empty());
}

#[test]
fn scrolling_invalidates_old_lines_and_requires_fresh_stability() {
    let mut a = Analyzer::default();
    let mut image = vec![0; PITCH * SIZE];
    for (i, y) in [80, 80, 80, 84, 88, 92, 96, 96, 96].into_iter().enumerate() {
        image.fill(0);
        strokes(&mut image, y, 220);
        let t = a.analyze((0, 0), &image, PITCH);
        if i == 2 || i == 8 {
            assert!(t.footholds.iter().any(|e| e.y == y as i32));
        } else {
            assert!(t.footholds.is_empty());
        }
    }
}
