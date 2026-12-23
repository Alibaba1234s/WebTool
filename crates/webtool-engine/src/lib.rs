pub mod cadence;
pub mod scene;
pub mod shaders;
pub mod telemetry;

use std::alloc::{alloc, dealloc, Layout};

use cadence::{CadenceTracker, TargetMode};
use scene::SceneCutGuard;
use shaders::{compute_uniforms, shader_source, QualityPreset};
use telemetry::{PulseKind, TelemetryBuffer};

const DEFAULT_MOTION_STRENGTH: f32 = 0.85;
const DEFAULT_SCENE_CUT_SENSITIVITY: f32 = 0.65;
const DEFAULT_SHARPNESS: f32 = 0.20;
const DEFAULT_DISPLAY_HZ: f32 = 60.0;

/// Fixed 64-byte per-tick decision shared across the WASM C-FFI boundary.
#[repr(C)]
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct FrameDecision {
    pub should_render: u32,
    pub should_interpolate: u32,
    pub is_scene_cut: u32,
    pub display_capped: u32,
    pub alpha: f32,
    pub source_fps: f32,
    pub target_fps: f32,
    pub output_fps: f32,
    pub frame_time_ms: f32,
    pub search_radius: f32,
    pub flow_scale: f32,
    pub occlusion_bias: f32,
    pub sharpen_amount: f32,
    pub bilateral_passes: u32,
    pub interpolated_count: u32,
    pub original_count: u32,
}

const _: () = assert!(core::mem::size_of::<FrameDecision>() == 64);

/// Core interpolation engine state exposed to JS/WebGL2 via C-FFI exports.
pub struct WebToolEngine {
    cadence: CadenceTracker,
    scene: SceneCutGuard,
    telemetry: TelemetryBuffer,
    enabled: bool,
    mode: TargetMode,
    preset: QualityPreset,
    motion_strength: f32,
    scene_cut_sensitivity: f32,
    sharpness: f32,
    display_hz: f32,
    last_scene_cut: bool,
    last_decision: FrameDecision,
}

impl Default for WebToolEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl WebToolEngine {
    pub fn new() -> Self {
        Self {
            cadence: CadenceTracker::new(),
            scene: SceneCutGuard::new(),
            telemetry: TelemetryBuffer::new(),
            enabled: false,
            mode: TargetMode::Auto2x,
            preset: QualityPreset::Balanced,
            motion_strength: DEFAULT_MOTION_STRENGTH,
            scene_cut_sensitivity: DEFAULT_SCENE_CUT_SENSITIVITY,
            sharpness: DEFAULT_SHARPNESS,
            display_hz: DEFAULT_DISPLAY_HZ,
            last_scene_cut: false,
            last_decision: FrameDecision::default(),
        }
    }
}

/// Allocates a new `WebToolEngine` instance on the heap and returns its raw pointer.
#[no_mangle]
pub extern "C" fn engine_new() -> *mut WebToolEngine {
    Box::into_raw(Box::new(WebToolEngine::new()))
}

/// Frees a `WebToolEngine` instance previously returned by `engine_new`.
///
/// # Safety
/// `ptr` must be null or a valid pointer previously returned by `engine_new` that has not been freed.
#[allow(clippy::not_unsafe_ptr_arg_deref)]
#[no_mangle]
pub extern "C" fn engine_free(ptr: *mut WebToolEngine) {
    if ptr.is_null() {
        return;
    }
    unsafe {
        drop(Box::from_raw(ptr));
    }
}

/// Allocates `len` bytes aligned to 1 byte in WASM linear memory for host-to-guest copies.
#[no_mangle]
pub extern "C" fn engine_alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return core::ptr::null_mut();
    }
    let Ok(layout) = Layout::from_size_align(len, 1) else {
        return core::ptr::null_mut();
    };
    unsafe { alloc(layout) }
}

/// Releases a buffer previously returned by `engine_alloc` with the same `len`.
///
/// # Safety
/// `ptr` must be null or a live pointer returned by `engine_alloc(len)`.
#[allow(clippy::not_unsafe_ptr_arg_deref)]
#[no_mangle]
pub extern "C" fn engine_dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    let Ok(layout) = Layout::from_size_align(len, 1) else {
        return;
    };
    unsafe {
        dealloc(ptr, layout);
    }
}

/// Updates engine configuration parameters safely, clamping invalid floats into valid bounds.
///
/// # Safety
/// `ptr` must be null or a valid, exclusively accessible pointer returned by `engine_new`.
#[allow(clippy::too_many_arguments, clippy::not_unsafe_ptr_arg_deref)]
#[no_mangle]
pub extern "C" fn engine_configure(
    ptr: *mut WebToolEngine,
    enabled: u32,
    mode: u32,
    preset: u32,
    motion_strength: f32,
    scene_cut_sensitivity: f32,
    sharpness: f32,
    display_hz: f32,
) {
    if ptr.is_null() {
        return;
    }
    let engine = unsafe { &mut *ptr };
    engine.enabled = enabled != 0;
    engine.mode = TargetMode::from_u32(mode);
    engine.preset = QualityPreset::from_u32(preset);
    engine.motion_strength = if motion_strength.is_finite() {
        motion_strength.clamp(0.0, 1.0)
    } else {
        DEFAULT_MOTION_STRENGTH
    };
    engine.scene_cut_sensitivity = if scene_cut_sensitivity.is_finite() {
        scene_cut_sensitivity.clamp(0.0, 1.0)
    } else {
        DEFAULT_SCENE_CUT_SENSITIVITY
    };
    engine.sharpness = if sharpness.is_finite() {
        sharpness.clamp(0.0, 1.0)
    } else {
        DEFAULT_SHARPNESS
    };
    engine.display_hz = if display_hz.is_finite() && display_hz > 1.0 {
        display_hz
    } else {
        DEFAULT_DISPLAY_HZ
    };
}

/// Resets cadence history, scene-cut baseline, telemetry ring buffer, and last decision.
///
/// # Safety
/// `ptr` must be null or a valid, exclusively accessible pointer returned by `engine_new`.
#[allow(clippy::not_unsafe_ptr_arg_deref)]
#[no_mangle]
pub extern "C" fn engine_reset(ptr: *mut WebToolEngine) {
    if ptr.is_null() {
        return;
    }
    let engine = unsafe { &mut *ptr };
    engine.cadence.reset();
    engine.scene.reset();
    engine.telemetry.reset();
    engine.last_scene_cut = false;
    engine.last_decision = FrameDecision::default();
}

/// Records a decoded video frame and evaluates its 16×9 luma grid for hard scene cuts.
/// Returns `1` when a scene cut is detected, otherwise `0`.
///
/// # Safety
/// `ptr` must be null or a valid pointer returned by `engine_new`. When `luma_ptr` is non-null
/// and `luma_len > 0`, it must point to at least `luma_len` readable bytes.
#[allow(clippy::not_unsafe_ptr_arg_deref)]
#[no_mangle]
pub extern "C" fn engine_on_video_frame(
    ptr: *mut WebToolEngine,
    media_time_ms: f64,
    now_ms: f64,
    luma_ptr: *const u8,
    luma_len: usize,
) -> u32 {
    if ptr.is_null() {
        return 0;
    }
    let engine = unsafe { &mut *ptr };
    engine.cadence.on_video_frame(media_time_ms, now_ms);

    if !luma_ptr.is_null() && luma_len > 0 {
        let luma = unsafe { core::slice::from_raw_parts(luma_ptr, luma_len) };
        engine.last_scene_cut = engine.scene.evaluate(luma, engine.scene_cut_sensitivity);
    } else {
        engine.last_scene_cut = false;
    }

    u32::from(engine.last_scene_cut)
}

/// Evaluates the current present tick, updates telemetry, and returns a pointer to the
/// internal 64-byte `FrameDecision` buffer.
///
/// # Safety
/// `ptr` must be null or a valid pointer returned by `engine_new`. The returned pointer stays
/// valid until the next call mutating the engine or `engine_free(ptr)`.
#[allow(clippy::not_unsafe_ptr_arg_deref)]
#[no_mangle]
pub extern "C" fn engine_tick(ptr: *mut WebToolEngine, now_ms: f64) -> *const FrameDecision {
    if ptr.is_null() {
        return core::ptr::null();
    }
    let engine = unsafe { &mut *ptr };
    let uniforms = compute_uniforms(engine.preset, engine.motion_strength, engine.sharpness);
    let step = engine
        .cadence
        .evaluate(now_ms, engine.mode, engine.display_hz, engine.last_scene_cut);

    let (should_render, should_interpolate, is_scene_cut, alpha, pulse) = if !engine.enabled {
        (0, 0, 0, 1.0, PulseKind::Passthrough)
    } else if engine.last_scene_cut {
        (1, 0, 1, 1.0, PulseKind::SceneCut)
    } else if step.should_interpolate {
        (1, 1, 0, step.alpha.clamp(0.0, 1.0), PulseKind::Interpolated)
    } else {
        (1, 0, 0, step.alpha.clamp(0.0, 1.0), PulseKind::Original)
    };

    engine.telemetry.record_tick(now_ms, pulse);

    engine.last_decision = FrameDecision {
        should_render,
        should_interpolate,
        is_scene_cut,
        display_capped: u32::from(step.display_capped),
        alpha,
        source_fps: step.source_fps,
        target_fps: step.target_fps,
        output_fps: engine.telemetry.output_fps(),
        frame_time_ms: engine.telemetry.frame_time_ms(),
        search_radius: uniforms.search_radius,
        flow_scale: uniforms.flow_scale,
        occlusion_bias: uniforms.occlusion_bias,
        sharpen_amount: uniforms.sharpen_amount,
        bilateral_passes: uniforms.bilateral_passes,
        interpolated_count: engine.telemetry.interpolated_count(),
        original_count: engine.telemetry.original_count(),
    };

    &engine.last_decision as *const FrameDecision
}

/// Returns a pointer to the UTF-8 GLSL ES 3.00 shader bytes, or null for unknown IDs.
#[no_mangle]
pub extern "C" fn engine_get_shader_ptr(shader_id: u32) -> *const u8 {
    let src = shader_source(shader_id);
    if src.is_empty() {
        core::ptr::null()
    } else {
        src.as_ptr()
    }
}

/// Returns the byte length of the GLSL ES 3.00 shader source, or `0` for unknown IDs.
#[no_mangle]
pub extern "C" fn engine_get_shader_len(shader_id: u32) -> usize {
    shader_source(shader_id).len()
}

/// Copies retained pulse classifications chronologically (oldest to newest) into `out_ptr`.
///
/// # Safety
/// `ptr` must be null or a valid pointer returned by `engine_new`. When `out_ptr` is non-null
/// and `max_len > 0`, it must point to at least `max_len` writable bytes.
#[allow(clippy::not_unsafe_ptr_arg_deref)]
#[no_mangle]
pub extern "C" fn engine_get_pulses(
    ptr: *mut WebToolEngine,
    out_ptr: *mut u8,
    max_len: usize,
) -> usize {
    if ptr.is_null() || out_ptr.is_null() || max_len == 0 {
        return 0;
    }
    let engine = unsafe { &*ptr };
    let out = unsafe { core::slice::from_raw_parts_mut(out_ptr, max_len) };
    engine.telemetry.copy_pulses(out)
}

#[cfg(test)]
mod ffi {
    use super::*;
    use crate::telemetry::PulseKind;

    #[test]
    fn frame_decision_layout_matches_contract() {
        assert_eq!(core::mem::size_of::<FrameDecision>(), 64);
        assert_eq!(core::mem::offset_of!(FrameDecision, should_render), 0);
        assert_eq!(core::mem::offset_of!(FrameDecision, should_interpolate), 4);
        assert_eq!(core::mem::offset_of!(FrameDecision, is_scene_cut), 8);
        assert_eq!(core::mem::offset_of!(FrameDecision, display_capped), 12);
        assert_eq!(core::mem::offset_of!(FrameDecision, alpha), 16);
        assert_eq!(core::mem::offset_of!(FrameDecision, source_fps), 20);
        assert_eq!(core::mem::offset_of!(FrameDecision, target_fps), 24);
        assert_eq!(core::mem::offset_of!(FrameDecision, output_fps), 28);
        assert_eq!(core::mem::offset_of!(FrameDecision, frame_time_ms), 32);
        assert_eq!(core::mem::offset_of!(FrameDecision, search_radius), 36);
        assert_eq!(core::mem::offset_of!(FrameDecision, flow_scale), 40);
        assert_eq!(core::mem::offset_of!(FrameDecision, occlusion_bias), 44);
        assert_eq!(core::mem::offset_of!(FrameDecision, sharpen_amount), 48);
        assert_eq!(core::mem::offset_of!(FrameDecision, bilateral_passes), 52);
        assert_eq!(core::mem::offset_of!(FrameDecision, interpolated_count), 56);
        assert_eq!(core::mem::offset_of!(FrameDecision, original_count), 60);
    }

    #[test]
    fn round_trips_engine_lifecycle_and_scene_cut() {
        let engine = engine_new();
        assert!(!engine.is_null());

        engine_configure(engine, 1, 0, 1, 0.85, 0.65, 0.20, 120.0);

        let luma_len = 144;
        let luma_ptr = engine_alloc(luma_len);
        assert!(!luma_ptr.is_null());

        let base_luma = [40u8; 144];
        unsafe {
            core::ptr::copy_nonoverlapping(base_luma.as_ptr(), luma_ptr, luma_len);
        }

        let mut last_t = 0.0;
        for i in 0..10_u32 {
            let t = i as f64 * (1000.0 / 30.0);
            last_t = t;
            let cut = engine_on_video_frame(engine, t, t, luma_ptr, luma_len);
            assert_eq!(cut, 0, "frame {i} should not be a scene cut");
            let dec_ptr = engine_tick(engine, t + 16.666);
            assert!(!dec_ptr.is_null());
        }

        let mid_ptr = engine_tick(engine, last_t + 16.666);
        assert!(!mid_ptr.is_null());
        let mid = unsafe { *mid_ptr };
        assert_eq!(mid.should_render, 1);
        assert_eq!(mid.should_interpolate, 1);
        assert_eq!(mid.is_scene_cut, 0);
        assert_eq!(mid.display_capped, 0);
        assert_eq!(mid.source_fps, 30.0);
        assert_eq!(mid.target_fps, 60.0);
        assert!((0.4..0.6).contains(&mid.alpha), "unexpected alpha: {}", mid.alpha);
        assert_eq!(mid.bilateral_passes, 1);
        assert_eq!(mid.search_radius, 4.0);
        assert!((mid.flow_scale - 0.85).abs() < 1e-6);
        assert!((mid.occlusion_bias - 0.30).abs() < 1e-6);
        assert!((mid.sharpen_amount - 0.13).abs() < 1e-6);

        // Push sudden inverted luma -> scene cut detected, next tick forces alpha = 1.0.
        let inverted_luma = [235u8; 144];
        unsafe {
            core::ptr::copy_nonoverlapping(inverted_luma.as_ptr(), luma_ptr, luma_len);
        }
        let cut_t = last_t + (1000.0 / 30.0);
        assert_eq!(engine_on_video_frame(engine, cut_t, cut_t, luma_ptr, luma_len), 1);

        let cut_ptr = engine_tick(engine, cut_t + 16.666);
        let cut = unsafe { *cut_ptr };
        assert_eq!(cut.should_render, 1);
        assert_eq!(cut.should_interpolate, 0);
        assert_eq!(cut.is_scene_cut, 1);
        assert_eq!(cut.alpha, 1.0);

        let mut pulses = [0u8; 64];
        let pulse_len = engine_get_pulses(engine, pulses.as_mut_ptr(), pulses.len());
        assert_eq!(pulse_len, 12);
        assert_eq!(pulses[pulse_len - 1], PulseKind::SceneCut as u8);

        // Shader pointer/length exports match valid GLSL ES 3.00 source.
        let s_len = engine_get_shader_len(4);
        let s_ptr = engine_get_shader_ptr(4);
        assert!(s_len > 0 && !s_ptr.is_null());
        assert_eq!(engine_get_shader_len(99), 0);
        assert!(engine_get_shader_ptr(99).is_null());

        // Null pointer guards never panic.
        assert!(engine_tick(core::ptr::null_mut(), 0.0).is_null());
        assert_eq!(
            engine_on_video_frame(core::ptr::null_mut(), 0.0, 0.0, luma_ptr, luma_len),
            0
        );
        assert_eq!(engine_get_pulses(engine, core::ptr::null_mut(), 64), 0);
        engine_free(core::ptr::null_mut());
        engine_reset(core::ptr::null_mut());
        engine_dealloc(core::ptr::null_mut(), 0);

        engine_dealloc(luma_ptr, luma_len);
        engine_free(engine);
    }
}
