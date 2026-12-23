(function (global) {
  'use strict';

  const VERSION = '1.0.0';
  const REPO_URL = 'https://github.com/Alibaba1234s/WebTool';
  const RELEASES_URL = 'https://github.com/Alibaba1234s/WebTool/releases/latest';
  const STORAGE_KEY = 'webtool_settings_v1';

  const MODES = Object.freeze({
    auto2x: 0,
    force60: 1,
    force120: 2,
  });

  const PRESETS = Object.freeze({
    flow: 0,
    balanced: 1,
    crisp: 2,
  });

  const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    mode: 'auto2x',
    preset: 'balanced',
    motionStrength: 0.85,
    sceneCutSensitivity: 0.65,
    sharpness: 0.20,
    showHud: true,
  });

  const MSG = Object.freeze({
    GET_STATE: 'WEBTOOL_GET_STATE',
    SET_SETTINGS: 'WEBTOOL_SET_SETTINGS',
    TOGGLE_ENABLED: 'WEBTOOL_TOGGLE_ENABLED',
    TOGGLE_COMPARE: 'WEBTOOL_TOGGLE_COMPARE',
    TAB_TELEMETRY: 'WEBTOOL_TAB_TELEMETRY',
    APPLY_STATE: 'WEBTOOL_APPLY_STATE',
    QUERY_TAB: 'WEBTOOL_QUERY_TAB',
  });

  function hasOwn(obj, key) {
    return typeof key === 'string' && Object.prototype.hasOwnProperty.call(obj, key);
  }

  function clampUnit(value, fallback) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return fallback;
    }
    if (value < 0) return 0;
    if (value > 1) return 1;
    return value;
  }

  /**
   * Normalizes partial or untrusted settings into a complete, valid settings object.
   */
  function sanitizeSettings(partial) {
    const src = partial && typeof partial === 'object' ? partial : {};
    return {
      enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_SETTINGS.enabled,
      mode: hasOwn(MODES, src.mode) ? src.mode : DEFAULT_SETTINGS.mode,
      preset: hasOwn(PRESETS, src.preset) ? src.preset : DEFAULT_SETTINGS.preset,
      motionStrength: clampUnit(src.motionStrength, DEFAULT_SETTINGS.motionStrength),
      sceneCutSensitivity: clampUnit(src.sceneCutSensitivity, DEFAULT_SETTINGS.sceneCutSensitivity),
      sharpness: clampUnit(src.sharpness, DEFAULT_SETTINGS.sharpness),
      showHud: typeof src.showHud === 'boolean' ? src.showHud : DEFAULT_SETTINGS.showHud,
    };
  }

  const WebToolProtocol = Object.freeze({
    VERSION,
    REPO_URL,
    RELEASES_URL,
    STORAGE_KEY,
    MODES,
    PRESETS,
    DEFAULT_SETTINGS,
    MSG,
    sanitizeSettings,
  });

  global.WebToolProtocol = WebToolProtocol;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = WebToolProtocol;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
