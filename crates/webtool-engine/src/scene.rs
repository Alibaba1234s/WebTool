const LUMA_GRID_LEN: usize = 144;
const DEFAULT_SENSITIVITY: f32 = 0.5;

/// Detects hard scene cuts and black/white luminance flashes from a 16×9 luma grid.
#[derive(Debug, Clone)]
pub struct SceneCutGuard {
    prev_luma: [u8; LUMA_GRID_LEN],
    prev_len: usize,
}

impl Default for SceneCutGuard {
    fn default() -> Self {
        Self::new()
    }
}

impl SceneCutGuard {
    pub fn new() -> Self {
        Self {
            prev_luma: [0; LUMA_GRID_LEN],
            prev_len: 0,
        }
    }

    /// Clears the stored baseline luma grid.
    pub fn reset(&mut self) {
        self.prev_luma = [0; LUMA_GRID_LEN];
        self.prev_len = 0;
    }

    /// Compares `luma_grid` (expected 144-byte 16×9 grid) against the previous frame.
    ///
    /// Returns `false` on an empty slice or when initializing the first baseline frame.
    /// Sensitivity in `[0.0, 1.0]` maps to:
    /// - `mad_thresh = 68.0 - sensitivity * 48.0`
    /// - `mean_thresh = 54.0 - sensitivity * 36.0`
    pub fn evaluate(&mut self, luma_grid: &[u8], sensitivity: f32) -> bool {
        if luma_grid.is_empty() {
            return false;
        }

        let len = luma_grid.len().min(LUMA_GRID_LEN);
        let curr = &luma_grid[..len];

        if self.prev_len != len {
            self.prev_luma[..len].copy_from_slice(curr);
            self.prev_len = len;
            return false;
        }

        let s = if sensitivity.is_finite() {
            sensitivity.clamp(0.0, 1.0)
        } else {
            DEFAULT_SENSITIVITY
        };
        let mad_thresh = 68.0 - s * 48.0;
        let mean_thresh = 54.0 - s * 36.0;

        let mut abs_diff_sum: u32 = 0;
        let mut prev_sum: u32 = 0;
        let mut curr_sum: u32 = 0;

        for (&p, &c) in self.prev_luma[..len].iter().zip(curr.iter()) {
            abs_diff_sum += p.abs_diff(c) as u32;
            prev_sum += p as u32;
            curr_sum += c as u32;
        }

        let inv_n = 1.0 / (len as f32);
        let mad = abs_diff_sum as f32 * inv_n;
        let mean_shift = (curr_sum as f32 - prev_sum as f32).abs() * inv_n;

        // Always update baseline to the new frame so the shot settles immediately after a cut.
        self.prev_luma[..len].copy_from_slice(curr);

        mad > mad_thresh || mean_shift > mean_thresh
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gradient_grid(shift: u8) -> [u8; LUMA_GRID_LEN] {
        let mut grid = [0u8; LUMA_GRID_LEN];
        for row in 0..9 {
            for col in 0..16_usize {
                let x = col.wrapping_add(shift as usize) % 16;
                let val = (x as f32 * (180.0 / 15.0) + row as f32 * 4.0).clamp(0.0, 255.0) as u8;
                grid[row * 16 + col] = val;
            }
        }
        grid
    }

    fn shifted_gradient(offset: i32) -> [u8; LUMA_GRID_LEN] {
        let mut grid = [0u8; LUMA_GRID_LEN];
        for row in 0..9 {
            for col in 0..16 {
                let x = (col as i32 + offset).clamp(0, 15);
                let val = (x as f32 * (180.0 / 15.0) + row as f32 * 4.0).clamp(0.0, 255.0) as u8;
                grid[row * 16 + col] = val;
            }
        }
        grid
    }

    #[test]
    fn detects_hard_cut_and_ignores_gradual_pan() {
        let mut guard = SceneCutGuard::new();

        // Empty slice returns false and does not panic.
        assert!(!guard.evaluate(&[], 0.65));

        // First frame initializes baseline and returns false.
        let base = shifted_gradient(0);
        assert!(!guard.evaluate(&base, 0.65));

        // 1-column gradual pan stays well below threshold even at high sensitivity.
        let pan = shifted_gradient(1);
        assert!(!guard.evaluate(&pan, 1.0));

        // Sudden bright flash trips cut guard.
        let flash = [250u8; LUMA_GRID_LEN];
        assert!(guard.evaluate(&flash, 0.65));

        // Next identical frame after cut settles back to false.
        assert!(!guard.evaluate(&flash, 0.65));

        // Sudden inverted pattern trips cut guard.
        let dark = gradient_grid(0).map(|v| 255u8.saturating_sub(v));
        assert!(guard.evaluate(&dark, 0.5));

        // Verify sensitivity scaling on a moderate shift (MAD = 35.0, mean_shift = 35.0).
        let mid_base = [100u8; LUMA_GRID_LEN];
        let mid_next = [135u8; LUMA_GRID_LEN];

        let mut low_sens = SceneCutGuard::new();
        assert!(!low_sens.evaluate(&mid_base, 0.2));
        // mad_thresh = 68 - 9.6 = 58.4, mean_thresh = 54 - 7.2 = 46.8 -> no cut
        assert!(!low_sens.evaluate(&mid_next, 0.2));

        let mut high_sens = SceneCutGuard::new();
        assert!(!high_sens.evaluate(&mid_base, 0.9));
        // mad_thresh = 68 - 43.2 = 24.8, mean_thresh = 54 - 32.4 = 21.6 -> cut
        assert!(high_sens.evaluate(&mid_next, 0.9));

        // Reset clears baseline so next frame returns false.
        high_sens.reset();
        assert!(!high_sens.evaluate(&mid_base, 1.0));
    }
}
