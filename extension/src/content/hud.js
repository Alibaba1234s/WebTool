(function (global) {
  'use strict';

  const AUTO_DIM_MS = 3000;
  const MIN_SPLIT = 0.05;
  const MAX_SPLIT = 0.95;

  const HUD_CSS = `
    :host {
      --chassis: #16191D;
      --panel: #20252C;
      --line: #2F3742;
      --ink: #F2F4F7;
      --ink-muted: #8E9AA9;
      --tally: #FF5A2C;
      --synth: #1FB6A6;
      all: initial;
      position: fixed;
      inset: 0;
      width: 0;
      height: 0;
      pointer-events: none;
      z-index: 2147483645;
      font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    }

    .wt-frame {
      position: fixed;
      left: 0;
      top: 0;
      width: 0;
      height: 0;
      pointer-events: none;
      overflow: hidden;
      display: none;
      box-sizing: border-box;
    }

    .wt-frame.is-visible {
      display: block;
    }

    .wt-pill {
      position: absolute;
      top: 12px;
      right: 12px;
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 5px 10px;
      border-radius: 999px;
      background: rgba(22, 25, 29, 0.84);
      border: 1px solid var(--line);
      backdrop-filter: blur(8px);
      -webkit-backdrop-filter: blur(8px);
      box-shadow: 0 2px 10px rgba(0, 0, 0, 0.35);
      color: var(--ink);
      font-family: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;
      font-size: 11px;
      font-weight: 600;
      line-height: 1;
      letter-spacing: 0.01em;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      pointer-events: none;
      opacity: 1;
      transition: opacity 220ms ease, top 160ms ease;
    }

    .wt-frame.is-compare .wt-pill {
      top: 44px;
    }

    .wt-pill.is-dimmed {
      opacity: 0.38;
    }

    .wt-pill.is-hidden {
      display: none;
    }

    .wt-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--synth);
      box-shadow: 0 0 0 2px rgba(31, 182, 166, 0.22);
      flex: 0 0 auto;
      animation: wt-pulse 1.8s ease-in-out infinite;
    }

    .wt-pill.is-capped .wt-dot {
      background: var(--tally);
      box-shadow: 0 0 0 2px rgba(255, 90, 44, 0.26);
    }

    @keyframes wt-pulse {
      0%, 100% {
        opacity: 1;
        transform: scale(1);
      }
      50% {
        opacity: 0.58;
        transform: scale(0.86);
      }
    }

    .wt-fps-arrow {
      color: var(--ink-muted);
      font-weight: 400;
    }

    .wt-fps-unit {
      color: var(--ink-muted);
      font-weight: 500;
    }

    .wt-compare {
      position: absolute;
      inset: 0;
      pointer-events: none;
      display: none;
    }

    .wt-frame.is-compare .wt-compare {
      display: block;
    }

    .wt-badge {
      position: absolute;
      top: 12px;
      padding: 4px 9px;
      border-radius: 999px;
      background: rgba(22, 25, 29, 0.84);
      border: 1px solid var(--line);
      backdrop-filter: blur(8px);
      -webkit-backdrop-filter: blur(8px);
      color: var(--ink);
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.02em;
      line-height: 1.1;
      pointer-events: none;
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.35);
    }

    .wt-badge-orig {
      left: 12px;
      color: var(--ink-muted);
    }

    .wt-badge-wt {
      right: 12px;
      border-color: rgba(31, 182, 166, 0.45);
      color: var(--synth);
    }

    .wt-handle {
      position: absolute;
      top: 50%;
      left: 50%;
      width: 28px;
      height: 28px;
      transform: translate(-50%, -50%);
      border-radius: 50%;
      background: var(--tally);
      border: 2px solid var(--ink);
      box-shadow: 0 3px 12px rgba(0, 0, 0, 0.48), 0 0 0 1px rgba(22, 25, 29, 0.72);
      color: #FFFFFF;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 0;
      cursor: ew-resize;
      pointer-events: auto;
      touch-action: none;
      user-select: none;
      outline: none;
      transition: transform 120ms ease, box-shadow 120ms ease;
    }

    .wt-handle:hover,
    .wt-handle:focus-visible,
    .wt-handle.is-dragging {
      transform: translate(-50%, -50%) scale(1.1);
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.56), 0 0 0 3px rgba(255, 90, 44, 0.34);
    }

    .wt-handle svg {
      width: 14px;
      height: 14px;
      display: block;
      pointer-events: none;
    }
  `;

  function getSafeFullscreenHost() {
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement || null;
    if (fsEl && fsEl.tagName === 'VIDEO') return null;
    return fsEl || document.documentElement;
  }

  function clampSplit(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 0.5;
    if (value < MIN_SPLIT) return MIN_SPLIT;
    if (value > MAX_SPLIT) return MAX_SPLIT;
    return value;
  }

  /**
   * Shadow-DOM Micro-HUD pill and A/B split-compare draggable handle.
   * Intercepts zero pointer events except directly on the compare drag thumb.
   */
  class WebToolHud {
    constructor(callbacks) {
      const cb = callbacks && typeof callbacks === 'object' ? callbacks : {};
      this.onSplitChange = typeof cb.onSplitChange === 'function' ? cb.onSplitChange : null;
      this.onExitCompare = typeof cb.onExitCompare === 'function' ? cb.onExitCompare : null;

      this.host = null;
      this.shadow = null;
      this.frameEl = null;
      this.pillEl = null;
      this.readoutEl = null;
      this.handleEl = null;

      this.rect = null;
      this.active = false;
      this.showHud = true;
      this.compareEnabled = false;
      this.splitPos = 0.5;
      this.lastMode = null;

      this._dragging = false;
      this._dimmed = false;
      this._dimTimer = null;
      this._destroyed = false;
      this._listenersBound = false;

      this._onPointerMoveDoc = this._onPointerMoveDoc.bind(this);
      this._onHandlePointerDown = this._onHandlePointerDown.bind(this);
      this._onHandlePointerMove = this._onHandlePointerMove.bind(this);
      this._onHandlePointerUp = this._onHandlePointerUp.bind(this);
      this._onHandleKeyDown = this._onHandleKeyDown.bind(this);
      this._onHandleSuppressClick = this._onHandleSuppressClick.bind(this);
      this._onFullscreenChange = this._onFullscreenChange.bind(this);
    }

    _hideFrame() {
      if (this.frameEl) {
        this.frameEl.classList.remove('is-visible');
        this.frameEl.classList.remove('is-compare');
      }
    }

    _ensureMounted() {
      if (this._destroyed) return;
      const rootTarget = getSafeFullscreenHost();
      if (!rootTarget) {
        this._hideFrame();
        return;
      }

      if (!this.host) {
        const host = document.createElement('div');
        host.className = 'webtool-hud-host';
        const shadow = host.attachShadow({ mode: 'open' });

        const style = document.createElement('style');
        style.textContent = HUD_CSS;

        const frame = document.createElement('div');
        frame.className = 'wt-frame';

        const pill = document.createElement('div');
        pill.className = 'wt-pill';
        pill.setAttribute('aria-live', 'off');

        const dot = document.createElement('span');
        dot.className = 'wt-dot';

        const readout = document.createElement('span');
        readout.className = 'wt-readout';
        readout.textContent = '– → – fps';

        pill.appendChild(dot);
        pill.appendChild(readout);

        const compare = document.createElement('div');
        compare.className = 'wt-compare';

        const origBadge = document.createElement('div');
        origBadge.className = 'wt-badge wt-badge-orig';
        origBadge.textContent = 'Original';

        const wtBadge = document.createElement('div');
        wtBadge.className = 'wt-badge wt-badge-wt';
        wtBadge.textContent = 'WebTool';

        const handle = document.createElement('button');
        handle.type = 'button';
        handle.className = 'wt-handle';
        handle.setAttribute('role', 'slider');
        handle.setAttribute('aria-label', 'Split compare position');
        handle.setAttribute('aria-valuemin', String(Math.round(MIN_SPLIT * 100)));
        handle.setAttribute('aria-valuemax', String(Math.round(MAX_SPLIT * 100)));
        handle.setAttribute('aria-valuenow', '50');
        handle.innerHTML =
          '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" ' +
          'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
          '<path d="M6 4.5L3 8l3 3.5"/><path d="M10 4.5L13 8l-3 3.5"/></svg>';

        handle.addEventListener('pointerdown', this._onHandlePointerDown);
        handle.addEventListener('pointermove', this._onHandlePointerMove);
        handle.addEventListener('pointerup', this._onHandlePointerUp);
        handle.addEventListener('pointercancel', this._onHandlePointerUp);
        handle.addEventListener('keydown', this._onHandleKeyDown);
        handle.addEventListener('click', this._onHandleSuppressClick);
        handle.addEventListener('dblclick', this._onHandleSuppressClick);

        compare.appendChild(origBadge);
        compare.appendChild(wtBadge);
        compare.appendChild(handle);

        frame.appendChild(pill);
        frame.appendChild(compare);

        shadow.appendChild(style);
        shadow.appendChild(frame);

        this.host = host;
        this.shadow = shadow;
        this.frameEl = frame;
        this.pillEl = pill;
        this.readoutEl = readout;
        this.handleEl = handle;
      }

      if (this.host.parentElement !== rootTarget) {
        rootTarget.appendChild(this.host);
      }

      if (!this._listenersBound) {
        this._listenersBound = true;
        document.addEventListener('pointermove', this._onPointerMoveDoc, { passive: true });
        document.addEventListener('fullscreenchange', this._onFullscreenChange);
        document.addEventListener('webkitfullscreenchange', this._onFullscreenChange);
      }
    }

    _onFullscreenChange() {
      if (this._destroyed || !this.host) return;
      const rootTarget = getSafeFullscreenHost();
      if (!rootTarget) {
        this._hideFrame();
        if (this.host.parentElement && this.host.parentElement.tagName === 'VIDEO' && document.documentElement) {
          document.documentElement.appendChild(this.host);
        }
        return;
      }
      if (this.host.parentElement !== rootTarget) {
        rootTarget.appendChild(this.host);
      }
      if (this.active && this.rect && (this.showHud || this.compareEnabled)) {
        this.setRect(this.rect);
        if (this.frameEl) {
          this.frameEl.classList.toggle('is-compare', this.compareEnabled);
        }
      }
    }

    _wakePill() {
      if (!this.pillEl) return;
      this._dimmed = false;
      this.pillEl.classList.remove('is-dimmed');

      if (this._dimTimer !== null) {
        clearTimeout(this._dimTimer);
      }
      this._dimTimer = setTimeout(() => {
        this._dimTimer = null;
        if (!this._destroyed && this.pillEl && this.active && !this.compareEnabled) {
          this._dimmed = true;
          this.pillEl.classList.add('is-dimmed');
        }
      }, AUTO_DIM_MS);
    }

    _onPointerMoveDoc(event) {
      if (!this.active || !this.rect || !this.showHud || this._destroyed) return;
      const x = event.clientX;
      const y = event.clientY;
      const r = this.rect;
      if (x >= r.left && x <= r.left + r.width && y >= r.top && y <= r.top + r.height) {
        this._wakePill();
      }
    }

    _updateSplitFromClientX(clientX) {
      if (!this.rect || this.rect.width <= 0) return;
      const next = clampSplit((clientX - this.rect.left) / this.rect.width);
      this.splitPos = next;
      this._syncHandlePosition();
      if (this.onSplitChange) {
        this.onSplitChange(next);
      }
    }

    _syncHandlePosition() {
      if (!this.handleEl) return;
      const pct = this.splitPos * 100;
      this.handleEl.style.left = `${pct}%`;
      this.handleEl.setAttribute('aria-valuenow', String(Math.round(pct)));
    }

    _onHandlePointerDown(event) {
      if (event.button !== 0 && event.pointerType === 'mouse') return;
      event.stopPropagation();
      event.preventDefault();
      this._dragging = true;
      this.handleEl.classList.add('is-dragging');
      try {
        this.handleEl.setPointerCapture(event.pointerId);
      } catch {
        // Ignore if pointer capture is unsupported.
      }
      this._updateSplitFromClientX(event.clientX);
      this._wakePill();
    }

    _onHandlePointerMove(event) {
      if (!this._dragging) return;
      event.stopPropagation();
      this._updateSplitFromClientX(event.clientX);
    }

    _onHandlePointerUp(event) {
      if (!this._dragging) return;
      event.stopPropagation();
      this._dragging = false;
      this.handleEl.classList.remove('is-dragging');
      try {
        if (this.handleEl.hasPointerCapture(event.pointerId)) {
          this.handleEl.releasePointerCapture(event.pointerId);
        }
      } catch {
        // Ignore capture release failures.
      }
    }

    _onHandleSuppressClick(event) {
      event.stopPropagation();
      event.preventDefault();
    }

    _onHandleKeyDown(event) {
      if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
        event.preventDefault();
        event.stopPropagation();
        this.splitPos = clampSplit(this.splitPos - 0.05);
        this._syncHandlePosition();
        if (this.onSplitChange) this.onSplitChange(this.splitPos);
      } else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        this.splitPos = clampSplit(this.splitPos + 0.05);
        this._syncHandlePosition();
        if (this.onSplitChange) this.onSplitChange(this.splitPos);
      } else if (event.key === 'Home') {
        event.preventDefault();
        event.stopPropagation();
        this.splitPos = MIN_SPLIT;
        this._syncHandlePosition();
        if (this.onSplitChange) this.onSplitChange(this.splitPos);
      } else if (event.key === 'End') {
        event.preventDefault();
        event.stopPropagation();
        this.splitPos = MAX_SPLIT;
        this._syncHandlePosition();
        if (this.onSplitChange) this.onSplitChange(this.splitPos);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (this.onExitCompare) this.onExitCompare();
      }
    }

    setRect(rect) {
      this.rect = rect && rect.width > 0 && rect.height > 0 ? rect : null;
      if (!this.frameEl) return;
      if (!this.rect || !this.active) {
        this.frameEl.classList.remove('is-visible');
        return;
      }
      this.frameEl.style.left = `${this.rect.left}px`;
      this.frameEl.style.top = `${this.rect.top}px`;
      this.frameEl.style.width = `${this.rect.width}px`;
      this.frameEl.style.height = `${this.rect.height}px`;
      this.frameEl.classList.add('is-visible');
    }

    setActive(active) {
      this.active = Boolean(active);
      if (!this.active && this.frameEl) {
        this.frameEl.classList.remove('is-visible');
        this.frameEl.classList.remove('is-compare');
        if (this._dimTimer !== null) {
          clearTimeout(this._dimTimer);
          this._dimTimer = null;
        }
      }
    }

    update(state) {
      if (this._destroyed || !state || typeof state !== 'object') return;

      const prevCompare = this.compareEnabled;
      const prevMode = this.lastMode;

      if (typeof state.active === 'boolean') this.active = state.active;
      if (typeof state.showHud === 'boolean') this.showHud = state.showHud;
      if (typeof state.compareEnabled === 'boolean') this.compareEnabled = state.compareEnabled;
      if (typeof state.splitPos === 'number' && Number.isFinite(state.splitPos)) {
        this.splitPos = clampSplit(state.splitPos);
      }
      if (typeof state.mode === 'string') this.lastMode = state.mode;
      if ('rect' in state) {
        this.rect = state.rect && state.rect.width > 0 && state.rect.height > 0 ? state.rect : null;
      }

      if (!this.active || (!this.showHud && !this.compareEnabled) || !getSafeFullscreenHost()) {
        this._hideFrame();
        return;
      }

      this._ensureMounted();
      if (!this.frameEl) return;

      this.setRect(this.rect);
      this.frameEl.classList.toggle('is-compare', this.compareEnabled);
      this.pillEl.classList.toggle('is-hidden', !this.showHud);

      if (state.telemetry && typeof state.telemetry === 'object') {
        const srcFps = state.telemetry.sourceFps > 0 ? Math.round(state.telemetry.sourceFps) : null;
        const tgtFps = state.telemetry.targetFps > 0 ? Math.round(state.telemetry.targetFps) : null;
        if (srcFps !== null && tgtFps !== null) {
          this.readoutEl.textContent = `${srcFps} \u2192 ${tgtFps} fps`;
        }
        this.pillEl.classList.toggle('is-capped', Boolean(state.telemetry.displayCapped));
      }

      this._syncHandlePosition();

      if (prevCompare !== this.compareEnabled || prevMode !== this.lastMode) {
        this._wakePill();
      } else if (this._dimTimer === null && !this._dimmed && !this.compareEnabled) {
        this._wakePill();
      }
    }

    destroy() {
      if (this._destroyed) return;
      this._destroyed = true;
      this.active = false;

      if (this._dimTimer !== null) {
        clearTimeout(this._dimTimer);
        this._dimTimer = null;
      }

      if (this._listenersBound) {
        this._listenersBound = false;
        document.removeEventListener('pointermove', this._onPointerMoveDoc);
        document.removeEventListener('fullscreenchange', this._onFullscreenChange);
        document.removeEventListener('webkitfullscreenchange', this._onFullscreenChange);
      }

      if (this.handleEl) {
        this.handleEl.removeEventListener('pointerdown', this._onHandlePointerDown);
        this.handleEl.removeEventListener('pointermove', this._onHandlePointerMove);
        this.handleEl.removeEventListener('pointerup', this._onHandlePointerUp);
        this.handleEl.removeEventListener('pointercancel', this._onHandlePointerUp);
        this.handleEl.removeEventListener('keydown', this._onHandleKeyDown);
        this.handleEl.removeEventListener('click', this._onHandleSuppressClick);
        this.handleEl.removeEventListener('dblclick', this._onHandleSuppressClick);
      }

      if (this.host && this.host.parentElement) {
        this.host.parentElement.removeChild(this.host);
      }

      this.host = null;
      this.shadow = null;
      this.frameEl = null;
      this.pillEl = null;
      this.readoutEl = null;
      this.handleEl = null;
      this.rect = null;
    }
  }

  global.WebToolHud = WebToolHud;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = WebToolHud;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
