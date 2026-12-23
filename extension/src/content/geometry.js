(function (global) {
  'use strict';

  const MIN_VIDEO_WIDTH = 240;
  const MIN_VIDEO_HEIGHT = 135;
  const MIN_DURATION_SEC = 3;
  const MIN_FLOW_DIM = 32;
  const DEFAULT_MAX_FLOW_WIDTH = 320;

  function isPositiveFinite(value) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0;
  }

  function toEvenClamped(value, minVal, maxVal) {
    const rounded = Math.round(value / 2) * 2;
    if (rounded < minVal) return minVal;
    if (rounded > maxVal) return maxVal;
    return rounded;
  }

  /**
   * Computes the rendered video rectangle inside containerRect for a CSS object-fit mode.
   * Returns null if container or video dimensions are invalid or non-positive.
   */
  function computeRenderedVideoRect(containerRect, videoWidth, videoHeight, objectFit) {
    if (
      !containerRect ||
      !isPositiveFinite(containerRect.width) ||
      !isPositiveFinite(containerRect.height) ||
      !isPositiveFinite(videoWidth) ||
      !isPositiveFinite(videoHeight)
    ) {
      return null;
    }

    const fit = typeof objectFit === 'string' ? objectFit.toLowerCase() : 'contain';
    const cLeft = Number.isFinite(containerRect.left) ? containerRect.left : 0;
    const cTop = Number.isFinite(containerRect.top) ? containerRect.top : 0;
    const cw = containerRect.width;
    const ch = containerRect.height;

    if (fit === 'fill') {
      return { left: cLeft, top: cTop, width: cw, height: ch };
    }

    const effectiveFit =
      fit === 'scale-down'
        ? (videoWidth <= cw && videoHeight <= ch ? 'none' : 'contain')
        : fit;

    if (effectiveFit === 'none') {
      return {
        left: cLeft + (cw - videoWidth) / 2,
        top: cTop + (ch - videoHeight) / 2,
        width: videoWidth,
        height: videoHeight,
      };
    }

    const videoAspect = videoWidth / videoHeight;
    const containerAspect = cw / ch;
    let width;
    let height;

    if (effectiveFit === 'cover') {
      if (videoAspect > containerAspect) {
        height = ch;
        width = ch * videoAspect;
      } else {
        width = cw;
        height = cw / videoAspect;
      }
    } else {
      // 'contain' (and default fallback for unrecognized modes)
      if (videoAspect > containerAspect) {
        width = cw;
        height = cw / videoAspect;
      } else {
        height = ch;
        width = ch * videoAspect;
      }
    }

    return {
      left: cLeft + (cw - width) / 2,
      top: cTop + (ch - height) / 2,
      width,
      height,
    };
  }

  /**
   * Computes even optical-flow working dimensions preserving aspect ratio,
   * bounded within [32, maxFlowWidth] on both axes so landscape and vertical videos stay fast.
   */
  function computeFlowDimensions(videoWidth, videoHeight, maxFlowWidth) {
    const rawCap = isPositiveFinite(maxFlowWidth) ? maxFlowWidth : DEFAULT_MAX_FLOW_WIDTH;
    const maxCap = Math.max(MIN_FLOW_DIM, Math.floor(rawCap / 2) * 2);

    if (!isPositiveFinite(videoWidth) || !isPositiveFinite(videoHeight)) {
      return { width: MIN_FLOW_DIM, height: MIN_FLOW_DIM };
    }

    const maxSourceDim = Math.max(videoWidth, videoHeight);
    const scale = maxSourceDim > maxCap ? maxCap / maxSourceDim : 1;

    return {
      width: toEvenClamped(videoWidth * scale, MIN_FLOW_DIM, maxCap),
      height: toEvenClamped(videoHeight * scale, MIN_FLOW_DIM, maxCap),
    };
  }

  /**
   * Pure predicate determining whether a video element's metrics qualify for interpolation.
   */
  function isEligibleVideo(videoMetrics) {
    if (!videoMetrics || typeof videoMetrics !== 'object') {
      return false;
    }
    const {
      width,
      height,
      videoWidth,
      videoHeight,
      paused,
      ended,
      readyState,
      duration,
      visible,
    } = videoMetrics;

    if (
      typeof width !== 'number' || !Number.isFinite(width) || width < MIN_VIDEO_WIDTH ||
      typeof height !== 'number' || !Number.isFinite(height) || height < MIN_VIDEO_HEIGHT ||
      !isPositiveFinite(videoWidth) ||
      !isPositiveFinite(videoHeight)
    ) {
      return false;
    }

    if (paused !== false || ended !== false) {
      return false;
    }

    if (typeof readyState !== 'number' || !Number.isFinite(readyState) || readyState < 2) {
      return false;
    }

    if (typeof duration !== 'number' || Number.isNaN(duration)) {
      return false;
    }
    if (Number.isFinite(duration) && duration <= MIN_DURATION_SEC) {
      return false;
    }

    if (visible === false) {
      return false;
    }

    return true;
  }

  /**
   * Maps user GPU budget (0.25..1.0) and quality preset to concrete GPU workload limits:
   * optical-flow pyramid resolution (160..640 px), search multiplier, extra smoothing pass,
   * and output canvas backing scale.
   */
  function computeGpuProfile(gpuBudget, preset) {
    const raw = typeof gpuBudget === 'number' && Number.isFinite(gpuBudget) ? gpuBudget : 0.80;
    const budget = Math.max(0.25, Math.min(1.0, raw));
    const t = (budget - 0.25) / 0.75;

    const presetCaps = {
      crisp: 240,
      balanced: 352,
      flow: 480,
      ultra: 640,
    };
    const key = typeof preset === 'string' && Object.prototype.hasOwnProperty.call(presetCaps, preset)
      ? preset
      : 'balanced';
    const topFlow = presetCaps[key];
    const minFlow = 160;
    const maxFlowWidth = Math.max(
      minFlow,
      Math.round((minFlow + t * (topFlow - minFlow)) / 16) * 16
    );
    const searchMultiplier = Number((0.75 + t * 0.55).toFixed(2));
    const extraBilateralPasses = budget >= 0.90 ? 1 : 0;
    const canvasScale =
      budget < 0.50
        ? Number((0.65 + ((budget - 0.25) / 0.25) * 0.35).toFixed(2))
        : 1.0;

    return {
      maxFlowWidth,
      searchMultiplier,
      extraBilateralPasses,
      canvasScale,
    };
  }

  /**
   * Maps user CPU budget (0.25..1.0) to concrete main-thread/compositor workload limits:
   * telemetry poll interval, DOM mutation debounce, and maximum compositor output FPS cap.
   */
  function computeCpuProfile(cpuBudget) {
    const raw = typeof cpuBudget === 'number' && Number.isFinite(cpuBudget) ? cpuBudget : 0.65;
    const budget = Math.max(0.25, Math.min(1.0, raw));
    const t = (budget - 0.25) / 0.75;

    const telemetryIntervalMs = Math.round(900 - t * 760);
    const scanDebounceMs = Math.round(650 - t * 530);
    let maxOutputFpsCap = 240;
    if (budget <= 0.35) {
      maxOutputFpsCap = 60;
    } else if (budget <= 0.55) {
      maxOutputFpsCap = 90;
    } else if (budget <= 0.80) {
      maxOutputFpsCap = 120;
    }

    return {
      telemetryIntervalMs,
      scanDebounceMs,
      maxOutputFpsCap,
    };
  }

  const WebToolGeometry = Object.freeze({
    computeRenderedVideoRect,
    computeFlowDimensions,
    isEligibleVideo,
    computeGpuProfile,
    computeCpuProfile,
  });

  global.WebToolGeometry = WebToolGeometry;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = WebToolGeometry;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
