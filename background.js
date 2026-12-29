import {
  DEFAULT_CONFIG,
  normalizeConfig,
  sampleNextDelayMs,
  formatBadgeDuration,
  isRefreshableUrl,
  getSafeOrigin,
} from "./shared/scheduler.js";

const STORAGE_KEY_TASKS = "autoRefreshTasks";
const STORAGE_KEY_DEFAULT_CONFIG = "autoRefreshDefaultConfig";
const ALARM_PREFIX = "refresh_tab_";
const KEEPALIVE_ALARM = "auto_refresh_keepalive";

const BADGE_COLOR_RUNNING = "#059669";
const BADGE_COLOR_PAUSED = "#d97706";

// In-memory timers keyed by tabId (string)
const activeTimeouts = new Map();
let badgeTickerId = null;

// Serialized async queue to prevent concurrent storage read/write races
let lockChain = Promise.resolve();
function withLock(fn) {
  const next = lockChain.then(fn, fn);
  lockChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

async function loadTasks() {
  const data = await chrome.storage.local.get(STORAGE_KEY_TASKS);
  const tasks = data[STORAGE_KEY_TASKS];
  return tasks && typeof tasks === "object" ? tasks : {};
}

async function saveTasks(tasks) {
  await chrome.storage.local.set({ [STORAGE_KEY_TASKS]: tasks });
}

async function loadDefaultConfig() {
  const data = await chrome.storage.local.get(STORAGE_KEY_DEFAULT_CONFIG);
  return normalizeConfig(data[STORAGE_KEY_DEFAULT_CONFIG] || DEFAULT_CONFIG);
}

async function saveDefaultConfig(config) {
  await chrome.storage.local.set({
    [STORAGE_KEY_DEFAULT_CONFIG]: normalizeConfig(config),
  });
}

function alarmNameForTab(tabId) {
  return `${ALARM_PREFIX}${tabId}`;
}

function clearTabTimers(tabId) {
  const key = String(tabId);
  if (activeTimeouts.has(key)) {
    clearTimeout(activeTimeouts.get(key));
    activeTimeouts.delete(key);
  }
  chrome.alarms.clear(alarmNameForTab(tabId)).catch(() => {});
}

async function updateTabBadge(tabId, task) {
  try {
    if (!task) {
      await chrome.action.setBadgeText({ tabId, text: "" });
      return;
    }
    if (task.status === "paused") {
      await chrome.action.setBadgeBackgroundColor({ tabId, color: BADGE_COLOR_PAUSED });
      if (typeof chrome.action.setBadgeTextColor === "function") {
        await chrome.action.setBadgeTextColor({ tabId, color: "#ffffff" });
      }
      await chrome.action.setBadgeText({ tabId, text: "||" });
      return;
    }
    if (task.status === "running" && task.nextRefreshAt) {
      const remaining = Math.max(0, task.nextRefreshAt - Date.now());
      await chrome.action.setBadgeBackgroundColor({ tabId, color: BADGE_COLOR_RUNNING });
      if (typeof chrome.action.setBadgeTextColor === "function") {
        await chrome.action.setBadgeTextColor({ tabId, color: "#ffffff" });
      }
      await chrome.action.setBadgeText({ tabId, text: formatBadgeDuration(remaining) });
      return;
    }
    await chrome.action.setBadgeText({ tabId, text: "" });
  } catch {
    // Tab may have been closed concurrently
  }
}

async function syncKeepAliveAndTicker(tasks) {
  const runningTasks = Object.values(tasks).filter((t) => t.status === "running");

  if (runningTasks.length > 0) {
    // Periodic alarm ensures SW wakes up & reconciles even if Chrome suspends it
    const existing = await chrome.alarms.get(KEEPALIVE_ALARM);
    if (!existing) {
      chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
    }

    if (badgeTickerId === null) {
      badgeTickerId = setInterval(() => {
        tickBadgesAndOverdue().catch(() => {});
      }, 1000);
    }
  } else {
    chrome.alarms.clear(KEEPALIVE_ALARM).catch(() => {});
    if (badgeTickerId !== null) {
      clearInterval(badgeTickerId);
      badgeTickerId = null;
    }
  }
}

function scheduleTabTrigger(task) {
  const tabId = task.tabId;
  clearTabTimers(tabId);

  if (task.status !== "running" || !task.nextRefreshAt) {
    return;
  }

  const expectedAt = task.nextRefreshAt;
  const delayMs = Math.max(0, expectedAt - Date.now());

  // Durable alarm backup (wakes service worker after sleep)
  chrome.alarms.create(alarmNameForTab(tabId), {
    when: Math.max(Date.now() + 100, expectedAt),
  });

  // High-precision in-memory timeout when delay is within 5 minutes
  if (delayMs <= 5 * 60 * 1000) {
    const timer = setTimeout(() => {
      activeTimeouts.delete(String(tabId));
      withLock(() => executeRefreshIfDue(tabId, expectedAt)).catch(() => {});
    }, delayMs);
    activeTimeouts.set(String(tabId), timer);
  }
}

async function executeRefreshIfDue(tabId, expectedAt = null) {
  const tasks = await loadTasks();
  const key = String(tabId);
  const task = tasks[key];

  if (!task || task.status !== "running" || !task.nextRefreshAt) {
    clearTabTimers(tabId);
    await syncKeepAliveAndTicker(tasks);
    return;
  }

  // Guard against stale timers or duplicate firing between timeout & alarm
  if (expectedAt !== null && task.nextRefreshAt !== expectedAt) {
    return;
  }
  if (Date.now() + 250 < task.nextRefreshAt) {
    scheduleTabTrigger(task);
    return;
  }

  // Verify tab still exists and check origin policy
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    delete tasks[key];
    clearTabTimers(tabId);
    await saveTasks(tasks);
    await syncKeepAliveAndTicker(tasks);
    return;
  }

  const currentUrl = tab.url || "";
  if (!isRefreshableUrl(currentUrl)) {
    delete tasks[key];
    clearTabTimers(tabId);
    await saveTasks(tasks);
    await updateTabBadge(tabId, null);
    await syncKeepAliveAndTicker(tasks);
    return;
  }

  const currentOrigin = getSafeOrigin(currentUrl);
  if (task.config.stopOnOriginChange && task.origin && currentOrigin && currentOrigin !== task.origin) {
    delete tasks[key];
    clearTabTimers(tabId);
    await saveTasks(tasks);
    await updateTabBadge(tabId, null);
    await syncKeepAliveAndTicker(tasks);
    return;
  }

  // Perform the reload
  try {
    await chrome.tabs.reload(tabId, { bypassCache: Boolean(task.config.bypassCache) });
  } catch (err) {
    task.lastError = err?.message || "刷新失败";
    delete tasks[key];
    clearTabTimers(tabId);
    await saveTasks(tasks);
    await updateTabBadge(tabId, null);
    await syncKeepAliveAndTicker(tasks);
    return;
  }

  const now = Date.now();
  task.refreshCount = (task.refreshCount || 0) + 1;
  task.lastRefreshAt = now;
  task.lastError = null;
  task.url = currentUrl;
  task.title = tab.title || task.title;
  task.favIconUrl = tab.favIconUrl || task.favIconUrl;

  const recent = Array.isArray(task.recentDelaysMs) ? task.recentDelaysMs.slice() : [];
  if (Number.isFinite(task.currentDelayMs)) {
    recent.push(task.currentDelayMs);
  }
  task.recentDelaysMs = recent.slice(-6);

  // Stop if max refresh count has been reached
  if (task.config.maxCount > 0 && task.refreshCount >= task.config.maxCount) {
    delete tasks[key];
    clearTabTimers(tabId);
    await saveTasks(tasks);
    await updateTabBadge(tabId, null);
    await syncKeepAliveAndTicker(tasks);
    return;
  }

  // Sample next human-like delay for the upcoming cycle
  const nextDelayMs = sampleNextDelayMs(task.config, task.currentDelayMs);
  task.currentDelayMs = nextDelayMs;
  task.nextRefreshAt = now + nextDelayMs;
  task.remainingMs = null;

  tasks[key] = task;
  await saveTasks(tasks);
  scheduleTabTrigger(task);
  await updateTabBadge(tabId, task);
  await syncKeepAliveAndTicker(tasks);
}

async function tickBadgesAndOverdue() {
  return withLock(async () => {
    const tasks = await loadTasks();
    const now = Date.now();
    const dueTabIds = [];

    for (const task of Object.values(tasks)) {
      if (task.status === "running" && task.nextRefreshAt) {
        if (now >= task.nextRefreshAt) {
          dueTabIds.push({ tabId: task.tabId, expectedAt: task.nextRefreshAt });
        } else {
          await updateTabBadge(task.tabId, task);
        }
      }
    }

    for (const item of dueTabIds) {
      await executeRefreshIfDue(item.tabId, item.expectedAt);
    }
  });
}

async function reconcileAllTasks() {
  return withLock(async () => {
    const tasks = await loadTasks();
    const existingTabs = await chrome.tabs.query({});
    const tabMap = new Map(existingTabs.map((t) => [t.id, t]));

    let dirty = false;
    const dueTabIds = [];

    for (const [key, task] of Object.entries(tasks)) {
      const liveTab = tabMap.get(task.tabId);
      if (!liveTab) {
        delete tasks[key];
        clearTabTimers(task.tabId);
        dirty = true;
        continue;
      }

      // Sync latest metadata
      task.title = liveTab.title || task.title;
      task.url = liveTab.url || task.url;
      task.favIconUrl = liveTab.favIconUrl || task.favIconUrl;

      if (task.status === "running") {
        if (!task.nextRefreshAt || Date.now() >= task.nextRefreshAt) {
          dueTabIds.push({ tabId: task.tabId, expectedAt: task.nextRefreshAt });
        } else {
          scheduleTabTrigger(task);
        }
      }
      await updateTabBadge(task.tabId, task);
    }

    if (dirty) {
      await saveTasks(tasks);
    }
    await syncKeepAliveAndTicker(tasks);

    for (const item of dueTabIds) {
      await executeRefreshIfDue(item.tabId, item.expectedAt);
    }
  });
}

// --- Command Handlers for Popup ---

async function startOrUpdateTask(tabId, rawConfig) {
  return withLock(async () => {
    const tab = await chrome.tabs.get(tabId);
    if (!tab || !isRefreshableUrl(tab.url)) {
      throw new Error("当前页面为浏览器内置页面，无法执行自动刷新");
    }

    const config = normalizeConfig(rawConfig);
    await saveDefaultConfig(config);

    const tasks = await loadTasks();
    const key = String(tabId);
    const prev = tasks[key];

    const now = Date.now();
    const firstDelayMs = sampleNextDelayMs(config, prev?.currentDelayMs ?? null);

    const task = {
      tabId,
      url: tab.url,
      origin: getSafeOrigin(tab.url),
      title: tab.title || tab.url,
      favIconUrl: tab.favIconUrl || "",
      config,
      status: "running",
      startedAt: prev?.startedAt || now,
      nextRefreshAt: now + firstDelayMs,
      remainingMs: null,
      currentDelayMs: firstDelayMs,
      refreshCount: prev?.refreshCount || 0,
      lastRefreshAt: prev?.lastRefreshAt || null,
      recentDelaysMs: Array.isArray(prev?.recentDelaysMs) ? prev.recentDelaysMs : [],
      lastError: null,
    };

    tasks[key] = task;
    await saveTasks(tasks);
    scheduleTabTrigger(task);
    await updateTabBadge(tabId, task);
    await syncKeepAliveAndTicker(tasks);
    return task;
  });
}

async function stopTask(tabId) {
  return withLock(async () => {
    const tasks = await loadTasks();
    const key = String(tabId);
    delete tasks[key];
    clearTabTimers(tabId);
    await saveTasks(tasks);
    await updateTabBadge(tabId, null);
    await syncKeepAliveAndTicker(tasks);
  });
}

async function stopAllTasks() {
  return withLock(async () => {
    const tasks = await loadTasks();
    for (const task of Object.values(tasks)) {
      clearTabTimers(task.tabId);
      await updateTabBadge(task.tabId, null);
    }
    await saveTasks({});
    await syncKeepAliveAndTicker({});
  });
}

async function togglePauseTask(tabId) {
  return withLock(async () => {
    const tasks = await loadTasks();
    const key = String(tabId);
    const task = tasks[key];
    if (!task) return null;

    const now = Date.now();
    if (task.status === "running") {
      task.status = "paused";
      task.remainingMs = Math.max(1000, (task.nextRefreshAt || now) - now);
      task.nextRefreshAt = null;
      clearTabTimers(tabId);
    } else {
      const resumeMs = Math.max(1000, task.remainingMs || sampleNextDelayMs(task.config));
      task.status = "running";
      task.nextRefreshAt = now + resumeMs;
      task.remainingMs = null;
      scheduleTabTrigger(task);
    }

    tasks[key] = task;
    await saveTasks(tasks);
    await updateTabBadge(tabId, task);
    await syncKeepAliveAndTicker(tasks);
    return task;
  });
}

async function refreshNowAndReset(tabId) {
  return withLock(async () => {
    const tasks = await loadTasks();
    const key = String(tabId);
    const task = tasks[key];
    const bypassCache = Boolean(task?.config?.bypassCache);

    await chrome.tabs.reload(tabId, { bypassCache });

    if (task) {
      const now = Date.now();
      task.refreshCount = (task.refreshCount || 0) + 1;
      task.lastRefreshAt = now;
      if (task.status === "running") {
        const nextDelayMs = sampleNextDelayMs(task.config, task.currentDelayMs);
        task.currentDelayMs = nextDelayMs;
        task.nextRefreshAt = now + nextDelayMs;
        scheduleTabTrigger(task);
      }
      tasks[key] = task;
      await saveTasks(tasks);
      await updateTabBadge(tabId, task);
    }
    return task || null;
  });
}

async function getFullState(activeTabId) {
  const [tasks, defaultConfig, allTabs] = await Promise.all([
    loadTasks(),
    loadDefaultConfig(),
    chrome.tabs.query({}),
  ]);
  const tabMap = new Map(allTabs.map((t) => [t.id, t]));

  const taskList = [];
  for (const task of Object.values(tasks)) {
    const liveTab = tabMap.get(task.tabId);
    if (!liveTab) continue;
    taskList.push({
      ...task,
      title: liveTab.title || task.title,
      url: liveTab.url || task.url,
      favIconUrl: liveTab.favIconUrl || task.favIconUrl,
    });
  }
  taskList.sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));

  const activeTask = activeTabId != null ? taskList.find((t) => t.tabId === activeTabId) || null : null;

  return {
    now: Date.now(),
    defaultConfig,
    activeTask,
    tasks: taskList,
  };
}

// --- Event Listeners ---

chrome.alarms.onAlarm.addListener((alarm) => {
  if (!alarm?.name) return;
  if (alarm.name === KEEPALIVE_ALARM) {
    reconcileAllTasks().catch(() => {});
    return;
  }
  if (alarm.name.startsWith(ALARM_PREFIX)) {
    const tabId = Number(alarm.name.slice(ALARM_PREFIX.length));
    if (Number.isInteger(tabId)) {
      withLock(() => executeRefreshIfDue(tabId, null)).catch(() => {});
    }
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  stopTask(tabId).catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  withLock(async () => {
    const tasks = await loadTasks();
    const key = String(tabId);
    const task = tasks[key];
    if (!task) return;

    let changed = false;

    if (changeInfo.url) {
      const newOrigin = getSafeOrigin(changeInfo.url);
      if (
        task.config.stopOnOriginChange &&
        task.origin &&
        newOrigin &&
        newOrigin !== task.origin
      ) {
        delete tasks[key];
        clearTabTimers(tabId);
        await saveTasks(tasks);
        await updateTabBadge(tabId, null);
        await syncKeepAliveAndTicker(tasks);
        return;
      }
      task.url = changeInfo.url;
      changed = true;
    }

    if (changeInfo.title) {
      task.title = changeInfo.title;
      changed = true;
    }
    if (tab?.favIconUrl && tab.favIconUrl !== task.favIconUrl) {
      task.favIconUrl = tab.favIconUrl;
      changed = true;
    }

    if (changed) {
      tasks[key] = task;
      await saveTasks(tasks);
    }

    // Re-apply badge because Chrome may clear per-tab badge across reloads
    if (changeInfo.status === "loading" || changeInfo.status === "complete") {
      await updateTabBadge(tabId, task);
    }
  }).catch(() => {});
});

chrome.runtime.onInstalled.addListener(() => {
  reconcileAllTasks().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  reconcileAllTasks().catch(() => {});
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    switch (message?.type) {
      case "GET_STATE":
        return { ok: true, data: await getFullState(message.tabId) };
      case "START_TASK":
        return { ok: true, data: await startOrUpdateTask(message.tabId, message.config) };
      case "STOP_TASK":
        await stopTask(message.tabId);
        return { ok: true };
      case "STOP_ALL":
        await stopAllTasks();
        return { ok: true };
      case "TOGGLE_PAUSE":
        return { ok: true, data: await togglePauseTask(message.tabId) };
      case "REFRESH_NOW":
        return { ok: true, data: await refreshNowAndReset(message.tabId) };
      case "FOCUS_TAB": {
        const tab = await chrome.tabs.update(message.tabId, { active: true });
        if (tab?.windowId != null) {
          await chrome.windows.update(tab.windowId, { focused: true });
        }
        return { ok: true };
      }
      default:
        return { ok: false, error: "未知指令" };
    }
  })()
    .then((res) => sendResponse(res))
    .catch((err) => sendResponse({ ok: false, error: err?.message || "操作失败" }));

  return true; // keep async message channel open
});

// Reconcile whenever service worker spins up
reconcileAllTasks().catch(() => {});
