const RING_CAPACITY: usize = 64;
const MAX_VALID_DELTA_MS: f64 = 2000.0;

/// Classification of each render tick recorded in the telemetry ring buffer.
#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PulseKind {
    Passthrough = 0,
    Original = 1,
    Interpolated = 2,
    SceneCut = 3,
}

/// Fixed 64-entry rolling ring buffer tracking output FPS, frame time, counters, and pulse strip.
#[derive(Debug, Clone)]
pub struct TelemetryBuffer {
    pulses: [u8; RING_CAPACITY],
    timestamps: [f64; RING_CAPACITY],
    head: usize,
    len: usize,
    interpolated_count: u32,
    original_count: u32,
}

impl Default for TelemetryBuffer {
    fn default() -> Self {
        Self::new()
    }
}

impl TelemetryBuffer {
    pub fn new() -> Self {
        Self {
            pulses: [0; RING_CAPACITY],
            timestamps: [0.0; RING_CAPACITY],
            head: 0,
            len: 0,
            interpolated_count: 0,
            original_count: 0,
        }
    }

    /// Clears all ring-buffer samples and frame counters.
    pub fn reset(&mut self) {
        *self = Self::new();
    }

    /// Records a render tick timestamp and classification into the 64-entry ring buffer.
    pub fn record_tick(&mut self, now_ms: f64, kind: PulseKind) {
        self.pulses[self.head] = kind as u8;
        self.timestamps[self.head] = now_ms;
        self.head = (self.head + 1) % RING_CAPACITY;
        if self.len < RING_CAPACITY {
            self.len += 1;
        }

        match kind {
            PulseKind::Original => self.original_count = self.original_count.saturating_add(1),
            PulseKind::Interpolated => {
                self.interpolated_count = self.interpolated_count.saturating_add(1)
            }
            PulseKind::Passthrough | PulseKind::SceneCut => {}
        }
    }

    /// Returns the rolling output frame rate in Hz derived from valid tick deltas.
    pub fn output_fps(&self) -> f32 {
        match self.mean_delta_ms() {
            Some(dt) if dt > 0.0 => (1000.0 / dt) as f32,
            _ => 0.0,
        }
    }

    /// Returns the rolling average frame interval in milliseconds.
    pub fn frame_time_ms(&self) -> f32 {
        self.mean_delta_ms().map_or(0.0, |dt| dt as f32)
    }

    /// Returns cumulative count of synthesized frames.
    pub fn interpolated_count(&self) -> u32 {
        self.interpolated_count
    }

    /// Returns cumulative count of original frames.
    pub fn original_count(&self) -> u32 {
        self.original_count
    }

    /// Copies pulses in chronological order (oldest to newest) into `out`.
    /// If `out` is smaller than the retained history, copies the newest `out.len()` entries.
    pub fn copy_pulses(&self, out: &mut [u8]) -> usize {
        if self.len == 0 || out.is_empty() {
            return 0;
        }

        let to_copy = out.len().min(self.len);
        let skip = self.len - to_copy;
        let oldest_idx = self.oldest_index();

        for (i, dst) in out[..to_copy].iter_mut().enumerate() {
            let src_idx = (oldest_idx + skip + i) % RING_CAPACITY;
            *dst = self.pulses[src_idx];
        }

        to_copy
    }

    fn oldest_index(&self) -> usize {
        if self.len == RING_CAPACITY {
            self.head
        } else {
            0
        }
    }

    fn mean_delta_ms(&self) -> Option<f64> {
        if self.len < 2 {
            return None;
        }

        let oldest_idx = self.oldest_index();
        let mut prev_t = self.timestamps[oldest_idx];
        let mut sum = 0.0;
        let mut count: u32 = 0;

        for i in 1..self.len {
            let curr_t = self.timestamps[(oldest_idx + i) % RING_CAPACITY];
            if prev_t.is_finite() && curr_t.is_finite() {
                let dt = curr_t - prev_t;
                if dt > 0.0 && dt < MAX_VALID_DELTA_MS {
                    sum += dt;
                    count += 1;
                }
            }
            prev_t = curr_t;
        }

        if count == 0 {
            None
        } else {
            Some(sum / count as f64)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tracks_rolling_fps_and_ring_buffer_order() {
        let mut buf = TelemetryBuffer::new();
        assert_eq!(buf.output_fps(), 0.0);
        assert_eq!(buf.frame_time_ms(), 0.0);

        for i in 0..80_u32 {
            let t = i as f64 * 8.333;
            let kind = if i % 2 == 0 {
                PulseKind::Original
            } else {
                PulseKind::Interpolated
            };
            buf.record_tick(t, kind);
        }

        let fps = buf.output_fps();
        let ft = buf.frame_time_ms();
        assert!((118.0..=122.0).contains(&fps), "unexpected fps: {fps}");
        assert!((8.1..=8.55).contains(&ft), "unexpected frame_time_ms: {ft}");
        assert_eq!(buf.original_count(), 40);
        assert_eq!(buf.interpolated_count(), 40);

        let mut out = [99u8; 64];
        let copied = buf.copy_pulses(&mut out);
        assert_eq!(copied, 64);

        // Oldest retained tick is i = 16 (even -> Original), newest is i = 79 (odd -> Interpolated).
        for (idx, &val) in out.iter().enumerate() {
            let expected = if (16 + idx) % 2 == 0 {
                PulseKind::Original as u8
            } else {
                PulseKind::Interpolated as u8
            };
            assert_eq!(val, expected, "mismatch at chronological index {idx}");
        }

        // Smaller output buffer receives latest entries chronologically.
        let mut tail = [0u8; 4];
        assert_eq!(buf.copy_pulses(&mut tail), 4);
        assert_eq!(
            tail,
            [
                PulseKind::Original as u8,
                PulseKind::Interpolated as u8,
                PulseKind::Original as u8,
                PulseKind::Interpolated as u8
            ]
        );

        buf.reset();
        assert_eq!(buf.original_count(), 0);
        assert_eq!(buf.interpolated_count(), 0);
        assert_eq!(buf.output_fps(), 0.0);
        assert_eq!(buf.copy_pulses(&mut out), 0);
    }
}
