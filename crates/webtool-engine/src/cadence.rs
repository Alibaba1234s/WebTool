const INTERVAL_WINDOW: usize = 11;
const MIN_INTERVAL_MS: f64 = 5.0;
const MAX_INTERVAL_MS: f64 = 250.0;
const SNAP_TOLERANCE: f32 = 0.025;
const DISPLAY_CAP_EPSILON: f32 = 1.5;
const SOURCE_TARGET_EPSILON: f32 = 0.5;
const PHASE_EDGE_MARGIN: f32 = 0.04;

/// Output frame rate target mode selected by the user.
#[repr(u32)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TargetMode {
    Auto2x = 0,
    Force60 = 1,
    Force120 = 2,
}

impl TargetMode {
    /// Converts a raw FFI integer into a `TargetMode`, defaulting unknown values to `Auto2x`.
    pub fn from_u32(v: u32) -> Self {
        match v {
            1 => Self::Force60,
            2 => Self::Force120,
            _ => Self::Auto2x,
        }
    }
}

/// Per-present cadence evaluation returned to the renderer.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CadenceStep {
    pub should_interpolate: bool,
    pub alpha: f32,
    pub source_fps: f32,
    pub target_fps: f32,
    pub display_capped: bool,
}

/// Tracks source video cadence via a median-of-11 interval filter and computes
/// interpolation phase while guarding against seeks, stalls, and scene cuts.
#[derive(Debug, Clone)]
pub struct CadenceTracker {
    intervals: [f64; INTERVAL_WINDOW],
    interval_len: usize,
    interval_cursor: usize,
    last_media_time_ms: Option<f64>,
    last_frame_now_ms: Option<f64>,
    has_pair: bool,
}

impl Default for CadenceTracker {
    fn default() -> Self {
        Self::new()
    }
}

impl CadenceTracker {
    pub fn new() -> Self {
        Self {
            intervals: [0.0; INTERVAL_WINDOW],
            interval_len: 0,
            interval_cursor: 0,
            last_media_time_ms: None,
            last_frame_now_ms: None,
            has_pair: false,
        }
    }

    /// Resets all tracked timestamps, interval history, and pair state.
    pub fn reset(&mut self) {
        *self = Self::new();
    }

    /// Records a decoded video frame presentation timestamp (`media_time_ms`) and
    /// wall-clock presentation timestamp (`now_ms`).
    pub fn on_video_frame(&mut self, media_time_ms: f64, now_ms: f64) {
        if !media_time_ms.is_finite() || !now_ms.is_finite() {
            self.has_pair = false;
            return;
        }

        if let (Some(prev_media), Some(prev_now)) =
            (self.last_media_time_ms, self.last_frame_now_ms)
        {
            let media_delta = media_time_ms - prev_media;
            let now_delta = now_ms - prev_now;
            let valid_media = (MIN_INTERVAL_MS..=MAX_INTERVAL_MS).contains(&media_delta);
            let valid_now_window = (0.0..=MAX_INTERVAL_MS).contains(&now_delta);

            if valid_media && valid_now_window {
                self.push_interval(media_delta);
                self.has_pair = now_delta >= MIN_INTERVAL_MS;
            } else {
                // Outlier (seek, stall, duplicate frame): reset interpolation pair
                // without polluting the locked interval history.
                self.has_pair = false;
            }
        } else {
            self.has_pair = false;
        }

        self.last_media_time_ms = Some(media_time_ms);
        self.last_frame_now_ms = Some(now_ms);
    }

    /// Evaluates whether the current render tick should interpolate and at what blend `alpha`.
    pub fn evaluate(
        &self,
        now_ms: f64,
        mode: TargetMode,
        display_hz: f32,
        is_scene_cut: bool,
    ) -> CadenceStep {
        let source_fps = self.source_fps();
        let desired_target = match mode {
            TargetMode::Auto2x => (source_fps * 2.0).clamp(24.0, 120.0),
            TargetMode::Force60 => 60.0,
            TargetMode::Force120 => 120.0,
        };

        let (target_fps, display_capped) =
            if display_hz.is_finite() && display_hz > 1.0 && desired_target > display_hz + DISPLAY_CAP_EPSILON {
                (display_hz, true)
            } else {
                (desired_target, false)
            };

        let (should_interpolate, alpha) =
            if !self.has_pair || is_scene_cut || target_fps <= source_fps + SOURCE_TARGET_EPSILON {
                (false, 1.0)
            } else {
                let raw_phase = match (self.last_frame_now_ms, self.median_interval_ms()) {
                    (Some(last_now), Some(interval_ms))
                        if now_ms.is_finite() && interval_ms > 0.0 =>
                    {
                        ((now_ms - last_now) / interval_ms).clamp(0.0, 1.0) as f32
                    }
                    _ => 1.0,
                };

                if raw_phase < PHASE_EDGE_MARGIN || raw_phase > 1.0 - PHASE_EDGE_MARGIN {
                    (false, if raw_phase < PHASE_EDGE_MARGIN { 0.0 } else { 1.0 })
                } else {
                    (true, raw_phase)
                }
            };

        CadenceStep {
            should_interpolate,
            alpha,
            source_fps,
            target_fps,
            display_capped,
        }
    }

    /// Returns the snapped source video frame rate in Hz, or `0.0` before locking.
    pub fn source_fps(&self) -> f32 {
        match self.median_interval_ms() {
            Some(interval_ms) if interval_ms > 0.0 => {
                Self::snap_fps((1000.0 / interval_ms) as f32)
            }
            _ => 0.0,
        }
    }

    fn push_interval(&mut self, interval_ms: f64) {
        self.intervals[self.interval_cursor] = interval_ms;
        self.interval_cursor = (self.interval_cursor + 1) % INTERVAL_WINDOW;
        if self.interval_len < INTERVAL_WINDOW {
            self.interval_len += 1;
        }
    }

    fn median_interval_ms(&self) -> Option<f64> {
        if self.interval_len == 0 {
            return None;
        }
        let mut sorted = [0.0_f64; INTERVAL_WINDOW];
        let slice = &mut sorted[..self.interval_len];
        slice.copy_from_slice(&self.intervals[..self.interval_len]);
        slice.sort_by(f64::total_cmp);

        let mid = self.interval_len / 2;
        if self.interval_len % 2 == 1 {
            Some(slice[mid])
        } else {
            Some((slice[mid - 1] + slice[mid]) * 0.5)
        }
    }

    fn snap_fps(measured_fps: f32) -> f32 {
        const NOMINAL_RATES: &[(f32, f32)] = &[
            (23.976, 24.0),
            (24.0, 24.0),
            (25.0, 25.0),
            (29.97, 30.0),
            (30.0, 30.0),
            (48.0, 48.0),
            (50.0, 50.0),
            (59.94, 60.0),
            (60.0, 60.0),
        ];

        let mut best: Option<(f32, f32)> = None;
        for &(candidate, nominal) in NOMINAL_RATES {
            let rel_err = (measured_fps - candidate).abs() / candidate;
            if rel_err <= SNAP_TOLERANCE {
                match best {
                    Some((best_err, _)) if rel_err >= best_err => {}
                    _ => best = Some((rel_err, nominal)),
                }
            }
        }

        best.map_or(measured_fps, |(_, nominal)| nominal)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn feed_frames(tracker: &mut CadenceTracker, count: usize, step_ms: f64) -> f64 {
        let mut t = 0.0;
        for i in 0..count {
            t = i as f64 * step_ms;
            tracker.on_video_frame(t, t);
        }
        t
    }

    #[test]
    fn locks_onto_standard_30_and_60_fps() {
        let mut tracker_30 = CadenceTracker::new();
        feed_frames(&mut tracker_30, 20, 33.3667);
        assert_eq!(tracker_30.source_fps(), 30.0);

        let mut tracker_60 = CadenceTracker::new();
        feed_frames(&mut tracker_60, 20, 16.6667);
        assert_eq!(tracker_60.source_fps(), 60.0);

        let mut tracker_24 = CadenceTracker::new();
        feed_frames(&mut tracker_24, 20, 41.708);
        assert_eq!(tracker_24.source_fps(), 24.0);
    }

    #[test]
    fn auto2x_doubles_30_to_60_and_60_to_120() {
        let mut tracker_30 = CadenceTracker::new();
        let last_30 = feed_frames(&mut tracker_30, 20, 33.3667);
        let step_30 = tracker_30.evaluate(last_30 + 16.66, TargetMode::Auto2x, 120.0, false);
        assert_eq!(step_30.target_fps, 60.0);
        assert!(step_30.should_interpolate);
        assert!((0.45..=0.55).contains(&step_30.alpha));
        assert!(!step_30.display_capped);

        let mut tracker_60 = CadenceTracker::new();
        let last_60 = feed_frames(&mut tracker_60, 20, 16.6667);
        let step_60 = tracker_60.evaluate(last_60 + 8.33, TargetMode::Auto2x, 120.0, false);
        assert_eq!(step_60.target_fps, 120.0);
        assert!(step_60.should_interpolate);
        assert!((0.45..=0.55).contains(&step_60.alpha));
        assert!(!step_60.display_capped);
    }

    #[test]
    fn flags_display_capped_when_60hz_panel_requests_120() {
        let mut tracker_60 = CadenceTracker::new();
        let last_60 = feed_frames(&mut tracker_60, 20, 16.6667);
        let capped = tracker_60.evaluate(last_60 + 8.33, TargetMode::Force120, 60.0, false);
        assert!(capped.display_capped);
        assert!(capped.target_fps <= 60.0);
        assert!((0.0..=1.0).contains(&capped.alpha));

        let mut tracker_30 = CadenceTracker::new();
        let last_30 = feed_frames(&mut tracker_30, 20, 33.3667);
        let uncapped = tracker_30.evaluate(last_30 + 16.66, TargetMode::Force60, 60.0, false);
        assert!(!uncapped.display_capped);
        assert_eq!(uncapped.target_fps, 60.0);
    }

    #[test]
    fn handles_seek_and_stall_outliers_cleanly() {
        let mut tracker = CadenceTracker::new();
        let last_t = feed_frames(&mut tracker, 20, 33.3667);
        assert_eq!(tracker.source_fps(), 30.0);

        let stall_t = last_t + 45_000.0;
        tracker.on_video_frame(stall_t, stall_t);
        assert_eq!(tracker.source_fps(), 30.0);
        let stall_step = tracker.evaluate(stall_t + 16.66, TargetMode::Auto2x, 120.0, false);
        assert!(!stall_step.should_interpolate);
        assert!((0.0..=1.0).contains(&stall_step.alpha));

        let seek_media = stall_t - 10_000.0;
        let seek_now = stall_t + 33.3667;
        tracker.on_video_frame(seek_media, seek_now);
        assert_eq!(tracker.source_fps(), 30.0);
        let seek_step = tracker.evaluate(seek_now + 16.66, TargetMode::Auto2x, 120.0, false);
        assert!(!seek_step.should_interpolate);
        assert!((0.0..=1.0).contains(&seek_step.alpha));
    }

    #[test]
    fn forces_alpha_one_on_scene_cut() {
        let mut tracker = CadenceTracker::new();
        let last_t = feed_frames(&mut tracker, 20, 33.3667);
        let step = tracker.evaluate(last_t + 16.66, TargetMode::Auto2x, 120.0, true);
        assert!(!step.should_interpolate);
        assert_eq!(step.alpha, 1.0);
    }
}
