import {
  MIN_INTERVAL_MS,
  normalizeConfig,
  computeEffectiveBounds,
  formatCountdown,
  formatDurationZh,
  formatShortDelay,
  isRefreshableUrl,
} from "./shared/scheduler.js";

const el = {
  statusBadge: document.getElementById("statusBadge"),
  tabFavicon: document.getElementById("tabFavicon"),
  tabTitle: document.getElementById("tabTitle"),
  tabHost: document.getElementById("tabHost"),
  restrictedNotice: document.getElementById("restrictedNotice"),
  errorNotice: document.getElementById("errorNotice"),

  liveCard: document.getElementById("liveCard"),
  liveLabel: document.getElementById("liveLabel"),
  liveCountdown: document.getElementById("liveCountdown"),
  liveCurrentDelay: document.getElementById("liveCurrentDelay"),
  liveProgressBar: document.getElementById("liveProgressBar"),
  liveCount: document.getElementById("liveCount"),
  liveMaxWrap: document.getElementById("liveMaxWrap"),
  liveMax: document.getElementById("liveMax"),
  liveLastAt: document.getElementById("liveLastAt"),
  recentWrap: document.getElementById("recentWrap"),
  recentList: document.getElementById("recentList"),
  btnPause: document.getElementById("btnPause"),
  btnRefreshNow: document.getElementById("btnRefreshNow"),
  btnStop: document.getElementById("btnStop"),

  configForm: document.getElementById("configForm"),
  baseIntervalBlock: document.getElementById("baseIntervalBlock"),
  presetRow: document.getElementById("presetRow"),
  baseValue: document.getElementById("baseValue"),
  baseUnit: document.getElementById("baseUnit"),

  randomEnabled: document.getElementById("randomEnabled"),
  randomOptions: document.getElementById("randomOptions"),
  jitterPanel: document.getElementById("jitterPanel"),
  rangePanel: document.getElementById("rangePanel"),
  jitterValue: document.getElementById("jitterValue"),
  jitterUnit: document.getElementById("jitterUnit"),
  rangeUnit: document.getElementById("rangeUnit"),
  rangeMin: document.getElementById("rangeMin"),
  rangeMax: document.getElementById("rangeMax"),
  rangePreview: document.getElementById("rangePreview"),

  bypassCache: document.getElementById("bypassCache"),
  stopOnOriginChange: document.getElementById("stopOnOriginChange"),
  maxCount: document.getElementById("maxCount"),
  btnStart: document.getElementById("btnStart"),

  tasksCard: document.getElementById("tasksCard"),
  tasksCount: document.getElementById("tasksCount"),
  tasksList: document.getElementById("tasksList"),
  btnStopAll: document.getElementById("btnStopAll"),
};

let currentTab = null;
let state = {
  activeTask: null,
  tasks: [],
  defaultConfig: null,
};
let formMode = "jitter"; // "jitter" | "range"
let formDistribution = "human"; // "human" | "uniform"
let formPopulated = false;
let uiTimerId = null;

function showError(msg) {
  if (!msg) {
    el.errorNotice.hidden = true;
    el.errorNotice.textContent = "";
    return;
  }
  el.errorNotice.hidden = false;
  el.errorNotice.textContent = msg;
}

async function sendBg(payload) {
  const res = await chrome.runtime.sendMessage(payload);
  if (!res?.ok) {
    throw new Error(res?.error || "与后台服务通信失败");
  }
  return res.data;
}

function chooseBestUnit(ms, allowHours = true) {
  if (allowHours && ms >= 3_600_000 && ms % 3_600_000 === 0) {
    return { value: ms / 3_600_000, unit: 3_600_000 };
  }
  if (ms >= 60_000 && ms % 60_000 === 0) {
    return { value: ms / 60_000, unit: 60_000 };
  }
  return { value: Math.round(ms / 1000), unit: 1000 };
}

function populateFormFromConfig(rawConfig) {
  const cfg = normalizeConfig(rawConfig);

  const base = chooseBestUnit(cfg.baseMs, true);
  el.baseValue.value = String(base.value);
  el.baseUnit.value = String(base.unit);

  el.randomEnabled.checked = cfg.randomEnabled;
  formMode = cfg.randomMode;
  formDistribution = cfg.distribution;

  const jitter = chooseBestUnit(cfg.jitterMs, false);
  el.jitterValue.value = String(jitter.value);
  el.jitterUnit.value = String(jitter.unit);

  const useMinUnit = cfg.minMs >= 60_000 && cfg.maxMs >= 60_000 && cfg.minMs % 60_000 === 0 && cfg.maxMs % 60_000 === 0;
  const rUnit = useMinUnit ? 60_000 : 1000;
  el.rangeUnit.value = String(rUnit);
  el.rangeMin.value = String(Math.round(cfg.minMs / rUnit));
  el.rangeMax.value = String(Math.round(cfg.maxMs / rUnit));

  el.bypassCache.checked = cfg.bypassCache;
  el.stopOnOriginChange.checked = cfg.stopOnOriginChange;
  el.maxCount.value = String(cfg.maxCount);

  syncFormVisibility();
  updatePresetHighlight();
  updateRangePreview();
}

function readConfigFromForm() {
  const baseMs = (Number(el.baseValue.value) || 0) * Number(el.baseUnit.value);
  const jitterMs = (Number(el.jitterValue.value) || 0) * Number(el.jitterUnit.value);
  const rUnit = Number(el.rangeUnit.value);
  const minMs = (Number(el.rangeMin.value) || 0) * rUnit;
  const maxMs = (Number(el.rangeMax.value) || 0) * rUnit;

  return normalizeConfig({
    baseMs: Math.max(MIN_INTERVAL_MS, baseMs),
    randomEnabled: el.randomEnabled.checked,
    randomMode: formMode,
    jitterMs: Math.max(0, jitterMs),
    minMs: Math.max(MIN_INTERVAL_MS, minMs),
    maxMs: Math.max(MIN_INTERVAL_MS, maxMs),
    distribution: formDistribution,
    bypassCache: el.bypassCache.checked,
    stopOnOriginChange: el.stopOnOriginChange.checked,
    maxCount: Number(el.maxCount.value) || 0,
  });
}

function syncFormVisibility() {
  const randomOn = el.randomEnabled.checked;
  el.randomOptions.hidden = !randomOn;

  const isRangeMode = randomOn && formMode === "range";
  el.baseIntervalBlock.hidden = isRangeMode;
  el.jitterPanel.hidden = !randomOn || isRangeMode;
  el.rangePanel.hidden = !isRangeMode;

  document.querySelectorAll(".seg-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.mode === formMode);
  });

  document.querySelectorAll(".dist-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.dist === formDistribution);
  });
}

function updatePresetHighlight() {
  const currentBaseMs = (Number(el.baseValue.value) || 0) * Number(el.baseUnit.value);
  el.presetRow.querySelectorAll(".preset-chip").forEach((chip) => {
    chip.classList.toggle("active", Number(chip.dataset.ms) === currentBaseMs);
  });
}

function updateRangePreview() {
  const cfg = readConfigFromForm();
  const { minMs, maxMs } = computeEffectiveBounds(cfg);

  if (!cfg.randomEnabled || minMs === maxMs) {
    el.rangePreview.textContent = `固定间隔刷新：每 ${formatDurationZh(minMs, false)}`;
    return;
  }

  const distLabel = cfg.distribution === "human" ? "正态拟真" : "均匀随机";
  el.rangePreview.textContent = `实际每次间隔：${formatDurationZh(minMs, false)} ~ ${formatDurationZh(maxMs, false)}（${distLabel}）`;
}

function formatTimeOfDay(epochMs) {
  if (!epochMs) return "--:--:--";
  const d = new Date(epochMs);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function renderTabHeader() {
  if (!currentTab) {
    el.tabTitle.textContent = "未检测到活动标签页";
    el.tabHost.textContent = "";
    el.restrictedNotice.hidden = false;
    el.btnStart.disabled = true;
    return;
  }

  el.tabTitle.textContent = currentTab.title || "未命名标签页";
  try {
    const parsed = new URL(currentTab.url || "");
    el.tabHost.textContent = parsed.host || currentTab.url || "";
  } catch {
    el.tabHost.textContent = currentTab.url || "";
  }

  if (currentTab.favIconUrl) {
    el.tabFavicon.src = currentTab.favIconUrl;
    el.tabFavicon.hidden = false;
  } else {
    el.tabFavicon.hidden = true;
  }

  const canRefresh = isRefreshableUrl(currentTab.url);
  el.restrictedNotice.hidden = canRefresh;
  el.btnStart.disabled = !canRefresh;
}

function renderLiveCard() {
  const task = state.activeTask;
  if (!task) {
    el.liveCard.hidden = true;
    el.statusBadge.textContent = "未启动";
    el.statusBadge.className = "status-pill status-idle";
    el.btnStart.textContent = "开始自动刷新";
    return;
  }

  el.liveCard.hidden = false;
  const isPaused = task.status === "paused";
  el.liveCard.classList.toggle("is-paused", isPaused);

  if (isPaused) {
    el.statusBadge.textContent = "已暂停";
    el.statusBadge.className = "status-pill status-paused";
    el.liveLabel.textContent = "已暂停（剩余时间）";
    el.btnPause.textContent = "继续";
  } else {
    el.statusBadge.textContent = "运行中";
    el.statusBadge.className = "status-pill status-running";
    el.liveLabel.textContent = "距离下次刷新";
    el.btnPause.textContent = "暂停";
  }

  el.btnStart.textContent = "应用新设置并重置计时";

  const remainingMs = isPaused
    ? Math.max(0, task.remainingMs || 0)
    : Math.max(0, (task.nextRefreshAt || Date.now()) - Date.now());

  el.liveCountdown.textContent = formatCountdown(remainingMs);
  el.liveCurrentDelay.textContent = formatDurationZh(task.currentDelayMs, true);

  const total = Math.max(1000, task.currentDelayMs || 1000);
  const progress = Math.min(100, Math.max(0, ((total - remainingMs) / total) * 100));
  el.liveProgressBar.style.width = `${progress.toFixed(1)}%`;

  el.liveCount.textContent = String(task.refreshCount || 0);
  if (task.config?.maxCount > 0) {
    el.liveMaxWrap.hidden = false;
    el.liveMax.textContent = String(task.config.maxCount);
  } else {
    el.liveMaxWrap.hidden = true;
  }
  el.liveLastAt.textContent = formatTimeOfDay(task.lastRefreshAt);

  const recent = Array.isArray(task.recentDelaysMs) ? task.recentDelaysMs : [];
  if (recent.length > 0) {
    el.recentWrap.hidden = false;
    el.recentList.innerHTML = "";
    for (const d of recent.slice(-5)) {
      const span = document.createElement("span");
      span.className = "recent-pill";
      span.textContent = formatShortDelay(d);
      el.recentList.appendChild(span);
    }
  } else {
    el.recentWrap.hidden = true;
  }
}

function renderTasksList() {
  const tasks = state.tasks || [];
  if (tasks.length === 0) {
    el.tasksCard.hidden = true;
    return;
  }

  el.tasksCard.hidden = false;
  el.tasksCount.textContent = String(tasks.length);
  el.tasksList.innerHTML = "";

  for (const task of tasks) {
    const li = document.createElement("li");
    li.className = "task-item";
    if (currentTab && task.tabId === currentTab.id) {
      li.classList.add("is-current");
    }

    const info = document.createElement("div");
    info.className = "task-info";
    info.title = "点击切换到该标签页";
    info.addEventListener("click", () => {
      sendBg({ type: "FOCUS_TAB", tabId: task.tabId }).catch(() => {});
    });

    const title = document.createElement("div");
    title.className = "task-item-title";
    title.textContent = task.title || task.url || `标签页 #${task.tabId}`;

    const sub = document.createElement("div");
    sub.className = "task-item-sub";
    const rem = task.status === "paused"
      ? `已暂停 · 剩 ${formatCountdown(task.remainingMs || 0)}`
      : `倒计时 ${formatCountdown(Math.max(0, (task.nextRefreshAt || Date.now()) - Date.now()))}`;
    sub.textContent = `${rem} · 已刷新 ${task.refreshCount || 0} 次`;

    info.appendChild(title);
    info.appendChild(sub);

    const stopBtn = document.createElement("button");
    stopBtn.type = "button";
    stopBtn.className = "task-stop-btn";
    stopBtn.textContent = "停止";
    stopBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      try {
        await sendBg({ type: "STOP_TASK", tabId: task.tabId });
        await refreshState();
      } catch (err) {
        showError(err.message);
      }
    });

    li.appendChild(info);
    li.appendChild(stopBtn);
    el.tasksList.appendChild(li);
  }
}

async function refreshState() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTab = tab || null;
  renderTabHeader();

  const data = await sendBg({
    type: "GET_STATE",
    tabId: currentTab?.id ?? null,
  });
  state = data;

  if (!formPopulated) {
    populateFormFromConfig(state.activeTask?.config || state.defaultConfig);
    formPopulated = true;
  }

  renderLiveCard();
  renderTasksList();
}

// --- Event Bindings ---

el.presetRow.addEventListener("click", (e) => {
  const btn = e.target.closest(".preset-chip");
  if (!btn) return;
  const ms = Number(btn.dataset.ms);
  const { value, unit } = chooseBestUnit(ms, true);
  el.baseValue.value = String(value);
  el.baseUnit.value = String(unit);

  // Auto-adjust jitter proportionally (~25%) if it currently exceeds base interval
  const currentJitterMs = (Number(el.jitterValue.value) || 0) * Number(el.jitterUnit.value);
  if (currentJitterMs >= ms) {
    const suggested = Math.max(2000, Math.round((ms * 0.25) / 1000) * 1000);
    const j = chooseBestUnit(suggested, false);
    el.jitterValue.value = String(j.value);
    el.jitterUnit.value = String(j.unit);
  }

  updatePresetHighlight();
  updateRangePreview();
});

el.randomEnabled.addEventListener("change", () => {
  syncFormVisibility();
  updateRangePreview();
});

document.querySelectorAll(".seg-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    formMode = btn.dataset.mode === "range" ? "range" : "jitter";
    syncFormVisibility();
    updateRangePreview();
  });
});

document.querySelectorAll(".dist-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    formDistribution = btn.dataset.dist === "uniform" ? "uniform" : "human";
    syncFormVisibility();
    updateRangePreview();
  });
});

[
  el.baseValue,
  el.baseUnit,
  el.jitterValue,
  el.jitterUnit,
  el.rangeUnit,
  el.rangeMin,
  el.rangeMax,
].forEach((input) => {
  input.addEventListener("input", () => {
    updatePresetHighlight();
    updateRangePreview();
  });
  input.addEventListener("change", () => {
    updatePresetHighlight();
    updateRangePreview();
  });
});

el.configForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  showError("");
  if (!currentTab?.id) return;

  try {
    const config = readConfigFromForm();
    await sendBg({
      type: "START_TASK",
      tabId: currentTab.id,
      config,
    });
    await refreshState();
  } catch (err) {
    showError(err.message);
  }
});

el.btnPause.addEventListener("click", async () => {
  showError("");
  if (!currentTab?.id) return;
  try {
    await sendBg({ type: "TOGGLE_PAUSE", tabId: currentTab.id });
    await refreshState();
  } catch (err) {
    showError(err.message);
  }
});

el.btnRefreshNow.addEventListener("click", async () => {
  showError("");
  if (!currentTab?.id) return;
  try {
    await sendBg({ type: "REFRESH_NOW", tabId: currentTab.id });
    await refreshState();
  } catch (err) {
    showError(err.message);
  }
});

el.btnStop.addEventListener("click", async () => {
  showError("");
  if (!currentTab?.id) return;
  try {
    await sendBg({ type: "STOP_TASK", tabId: currentTab.id });
    await refreshState();
  } catch (err) {
    showError(err.message);
  }
});

el.btnStopAll.addEventListener("click", async () => {
  showError("");
  try {
    await sendBg({ type: "STOP_ALL" });
    await refreshState();
  } catch (err) {
    showError(err.message);
  }
});

// Initialize & keep countdown crisp every 500ms while popup is open
refreshState().catch((err) => showError(err.message));

let uiTick = 0;
uiTimerId = setInterval(() => {
  uiTick += 1;
  renderLiveCard();
  renderTasksList();
  if (uiTick % 2 === 0) {
    refreshState().catch(() => {});
  }
}, 500);

window.addEventListener("unload", () => {
  if (uiTimerId !== null) clearInterval(uiTimerId);
});
