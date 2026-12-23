'use strict';

if (typeof globalThis.WebToolProtocol === 'undefined' && typeof importScripts === 'function') {
  importScripts('shared/protocol.js');
}

const api = typeof browser !== 'undefined' ? browser : chrome;
const { STORAGE_KEY, DEFAULT_SETTINGS, MSG, sanitizeSettings } = globalThis.WebToolProtocol;

const VALID_STATUSES = new Set(['idle', 'active', 'protected', 'software_gpu', 'paused']);
const BADGE_COLORS = {
  off: { bg: '#4B5563', text: '#F2F4F7' },
  protected: { bg: '#FF5A2C', text: '#FFFFFF' },
  active: { bg: '#1FB6A6', text: '#111418' },
};

const tabStates = new Map();
let settingsCache = null;

function createTabState() {
  return {
    status: 'idle',
    compareSplit: false,
    telemetry: null,
  };
}

function getTabState(tabId) {
  if (typeof tabId !== 'number') return createTabState();
  let state = tabStates.get(tabId);
  if (!state) {
    state = createTabState();
    tabStates.set(tabId, state);
  }
  return state;
}

async function loadSettings() {
  try {
    const stored = await api.storage.local.get(STORAGE_KEY);
    settingsCache = sanitizeSettings(stored && stored[STORAGE_KEY]);
  } catch {
    settingsCache = sanitizeSettings(DEFAULT_SETTINGS);
  }
  return settingsCache;
}

async function ensureSettings() {
  if (settingsCache) return settingsCache;
  return loadSettings();
}

async function saveSettings(nextPartial) {
  const current = await ensureSettings();
  const next = sanitizeSettings({ ...current, ...nextPartial });
  settingsCache = next;
  await api.storage.local.set({ [STORAGE_KEY]: next });
  return next;
}

async function getActiveTabId() {
  try {
    const tabs = await api.tabs.query({ active: true, currentWindow: true });
    const tab = tabs && tabs[0];
    return tab && typeof tab.id === 'number' ? tab.id : null;
  } catch {
    return null;
  }
}

async function updateBadge(tabId, settings, tabState) {
  if (!api.action) return;
  const target = typeof tabId === 'number' ? { tabId } : {};

  let text = '';
  let palette = null;

  if (!settings.enabled) {
    text = 'OFF';
    palette = BADGE_COLORS.off;
  } else if (tabState && tabState.status === 'protected') {
    text = '!';
    palette = BADGE_COLORS.protected;
  } else if (tabState && tabState.status === 'software_gpu') {
    text = 'GPU';
    palette = BADGE_COLORS.protected;
  } else if (tabState && tabState.status === 'active') {
    const targetFps = tabState.telemetry && typeof tabState.telemetry.targetFps === 'number'
      ? tabState.telemetry.targetFps
      : 0;
    text = targetFps > 0 ? String(Math.round(targetFps)) : 'ON';
    palette = BADGE_COLORS.active;
  }

  try {
    await api.action.setBadgeText({ ...target, text });
    if (palette) {
      await api.action.setBadgeBackgroundColor({ ...target, color: palette.bg });
      if (typeof api.action.setBadgeTextColor === 'function') {
        await api.action.setBadgeTextColor({ ...target, color: palette.text });
      }
    }
  } catch {
    // Ignore badge updates for closed or restricted tabs.
  }
}

async function refreshAllBadges(settings) {
  await updateBadge(null, settings, null);
  try {
    const tabs = await api.tabs.query({});
    for (const tab of tabs || []) {
      if (typeof tab.id === 'number') {
        await updateBadge(tab.id, settings, tabStates.get(tab.id) || null);
      }
    }
  } catch {
    // Ignore query failures in restricted contexts.
  }
}

function sendMessageToTab(tabId, payload) {
  if (typeof tabId !== 'number') return;
  try {
    const maybePromise = api.tabs.sendMessage(tabId, payload);
    if (maybePromise && typeof maybePromise.catch === 'function') {
      maybePromise.catch(() => {});
    }
  } catch {
    // Content script may not be injected in restricted tabs.
  }
}

async function broadcastSettings(settings) {
  try {
    const tabs = await api.tabs.query({});
    for (const tab of tabs || []) {
      if (typeof tab.id === 'number') {
        sendMessageToTab(tab.id, { type: MSG.APPLY_STATE, settings });
      }
    }
  } catch {
    // Ignore restricted tab broadcast errors.
  }
}

async function applySettingsPatch(patch) {
  const settings = await saveSettings(patch);
  await refreshAllBadges(settings);
  await broadcastSettings(settings);
  return settings;
}

async function toggleCompareOnTab(tabId, explicitValue) {
  const resolvedTabId = typeof tabId === 'number' ? tabId : await getActiveTabId();
  if (resolvedTabId === null) {
    return { ok: false, tabId: null, compareSplit: false };
  }

  const state = getTabState(resolvedTabId);
  state.compareSplit = typeof explicitValue === 'boolean' ? explicitValue : !state.compareSplit;
  sendMessageToTab(resolvedTabId, {
    type: MSG.TOGGLE_COMPARE,
    compareSplit: state.compareSplit,
  });
  return { ok: true, tabId: resolvedTabId, compareSplit: state.compareSplit };
}

async function handleMessage(message, sender) {
  const type = message && message.type;

  if (type === MSG.GET_STATE) {
    const settings = await ensureSettings();
    const senderTabId = sender && sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : null;
    const tabId = typeof message.tabId === 'number'
      ? message.tabId
      : (senderTabId !== null ? senderTabId : await getActiveTabId());
    const tabState = tabId !== null ? getTabState(tabId) : createTabState();
    return {
      ok: true,
      tabId,
      settings,
      status: tabState.status,
      compareSplit: tabState.compareSplit,
      telemetry: tabState.telemetry,
    };
  }

  if (type === MSG.SET_SETTINGS) {
    const patch = message.settings && typeof message.settings === 'object'
      ? message.settings
      : (message.patch && typeof message.patch === 'object' ? message.patch : {});
    const settings = await applySettingsPatch(patch);
    return { ok: true, settings };
  }

  if (type === MSG.TOGGLE_ENABLED) {
    const current = await ensureSettings();
    const nextEnabled = typeof message.enabled === 'boolean' ? message.enabled : !current.enabled;
    const settings = await applySettingsPatch({ enabled: nextEnabled });
    return { ok: true, settings };
  }

  if (type === MSG.TOGGLE_COMPARE) {
    const senderTabId = sender && sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : null;
    const tabId = typeof message.tabId === 'number' ? message.tabId : senderTabId;
    return toggleCompareOnTab(tabId, message.compareSplit);
  }

  if (type === MSG.TAB_TELEMETRY) {
    const senderTabId = sender && sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : null;
    const tabId = senderTabId !== null
      ? senderTabId
      : (typeof message.tabId === 'number' ? message.tabId : null);
    if (tabId === null) return { ok: false };

    const state = getTabState(tabId);
    if (typeof message.status === 'string' && VALID_STATUSES.has(message.status)) {
      state.status = message.status;
    }
    if (typeof message.compareSplit === 'boolean') {
      state.compareSplit = message.compareSplit;
    }
    if (message.telemetry === null) {
      state.telemetry = null;
    } else if (
      message.telemetry &&
      typeof message.telemetry === 'object' &&
      !Array.isArray(message.telemetry)
    ) {
      state.telemetry = message.telemetry;
    }

    const settings = await ensureSettings();
    await updateBadge(tabId, settings, state);
    return { ok: true };
  }

  return null;
}

if (api.runtime && api.runtime.onInstalled) {
  api.runtime.onInstalled.addListener(async () => {
    const settings = await loadSettings();
    await api.storage.local.set({ [STORAGE_KEY]: settings });
    await refreshAllBadges(settings);
  });
}

if (api.runtime && api.runtime.onStartup) {
  api.runtime.onStartup.addListener(async () => {
    const settings = await loadSettings();
    await refreshAllBadges(settings);
  });
}

if (api.commands && api.commands.onCommand) {
  api.commands.onCommand.addListener(async (command) => {
    if (command === 'toggle-engine') {
      const current = await ensureSettings();
      await applySettingsPatch({ enabled: !current.enabled });
    } else if (command === 'toggle-compare') {
      const activeTabId = await getActiveTabId();
      await toggleCompareOnTab(activeTabId);
    }
  });
}

if (api.runtime && api.runtime.onMessage) {
  api.runtime.onMessage.addListener((message, sender, sendResponse) => {
    const type = message && message.type;
    if (
      type !== MSG.GET_STATE &&
      type !== MSG.SET_SETTINGS &&
      type !== MSG.TOGGLE_ENABLED &&
      type !== MSG.TOGGLE_COMPARE &&
      type !== MSG.TAB_TELEMETRY
    ) {
      return false;
    }

    handleMessage(message, sender)
      .then((response) => sendResponse(response))
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  });
}

if (api.storage && api.storage.onChanged) {
  api.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local' || !changes[STORAGE_KEY]) return;
    settingsCache = sanitizeSettings(changes[STORAGE_KEY].newValue);
    refreshAllBadges(settingsCache);
  });
}

if (api.tabs && api.tabs.onRemoved) {
  api.tabs.onRemoved.addListener((tabId) => {
    tabStates.delete(tabId);
  });
}

if (api.tabs && api.tabs.onUpdated) {
  api.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
    if (changeInfo && changeInfo.status === 'loading') {
      tabStates.delete(tabId);
      const settings = await ensureSettings();
      await updateBadge(tabId, settings, tabStates.get(tabId) || null);
    }
  });
}
