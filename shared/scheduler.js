// Pure scheduling & human-like randomization utilities (shared by background SW & popup)

export const MIN_INTERVAL_MS = 3000; // 3 seconds floor to prevent runaway reload loops
export const MAX_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours ceiling

export const DEFAULT_CONFIG = Object.freeze({
  baseMs: 30_000,
  randomEnabled: true,
  randomMode: "jitter", // "jitter" | "range"
  jitterMs: 8_000,
  minMs: 20_000,
  maxMs: 45_000,
  distribution: "human", // "human" | "uniform"
  bypassCache: false,
  stopOnOriginChange: true,
  maxCount: 0, // 0 = unlimited
});

export function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(value, min), max);
}

/**
 * Normalize raw config object into safe bounded values.
 */
export function normalizeConfig(raw = {}) {
  const merged = { ...DEFAULT_CONFIG, ...(raw && typeof raw === "object" ? raw : {}) };

  const baseMs = Math.round(clamp(Number(merged.baseMs) || DEFAULT_CONFIG.baseMs, MIN_INTERVAL_MS, MAX_INTERVAL_MS));
  const randomEnabled = Boolean(merged.randomEnabled);
  const randomMode = merged.randomMode === "range" ? "range" : "jitter";
  const jitterMs = Math.round(clamp(Math.abs(Number(merged.jitterMs) || 0), 0, MAX_INTERVAL_MS));

  let minMs = Math.round(clamp(Number(merged.minMs) || MIN_INTERVAL_MS, MIN_INTERVAL_MS, MAX_INTERVAL_MS));
  let maxMs = Math.round(clamp(Number(merged.maxMs) || baseMs, MIN_INTERVAL_MS, MAX_INTERVAL_MS));
  if (minMs > maxMs) {
    const tmp = minMs;
    minMs = maxMs;
    maxMs = tmp;
  }

  const distribution = merged.distribution === "uniform" ? "uniform" : "human";
  const bypassCache = Boolean(merged.bypassCache);
  const stopOnOriginChange = merged.stopOnOriginChange !== false;
  const maxCount = Math.max(0, Math.min(999_999, Math.floor(Number(merged.maxCount) || 0)));

  return {
    baseMs,
    randomEnabled,
    randomMode,
    jitterMs,
    minMs,
    maxMs,
    distribution,
    bypassCache,
    stopOnOriginChange,
    maxCount,
  };
}

/**
 * Compute effective [minMs, maxMs, centerMs] for a normalized config.
 */
export function computeEffectiveBounds(rawConfig) {
  const config = normalizeConfig(rawConfig);

  if (!config.randomEnabled) {
    return {
      minMs: config.baseMs,
      maxMs: config.baseMs,
      centerMs: config.baseMs,
    };
  }

  if (config.randomMode === "jitter") {
    const minMs = Math.round(clamp(config.baseMs - config.jitterMs, MIN_INTERVAL_MS, MAX_INTERVAL_MS));
    const maxMs = Math.round(clamp(config.baseMs + config.jitterMs, minMs, MAX_INTERVAL_MS));
    const centerMs = Math.round(clamp(config.baseMs, minMs, maxMs));
    return { minMs, maxMs, centerMs };
  }

  // "range" mode
  const minMs = config.minMs;
  const maxMs = Math.max(config.minMs, config.maxMs);
  const centerMs = Math.round((minMs + maxMs) / 2);
  return { minMs, maxMs, centerMs };
}

/**
 * Standard normal sample via Box-Muller transform.
 */
function sampleStandardNormal(rng) {
  let u1 = 0;
  let u2 = 0;
  while (u1 <= 1e-12) u1 = rng();
  while (u2 <= 1e-12) u2 = rng();
  return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
}

/**
 * Sample next refresh delay in milliseconds.
 * - "uniform": uniform random in [minMs, maxMs]
 * - "human": truncated normal distribution centered near centerMs, with slight
 *   natural read-pause tail (~12%) and anti-repetition resampling so consecutive
 *   refreshes mimic organic human browsing cadence.
 */
export function sampleNextDelayMs(rawConfig, lastDelayMs = null, rng = Math.random) {
  const config = normalizeConfig(rawConfig);
  const { minMs, maxMs, centerMs } = computeEffectiveBounds(config);

  if (maxMs <= minMs) {
    return Math.round(minMs);
  }

  const span = maxMs - minMs;

  const drawOnce = () => {
    if (config.distribution === "uniform") {
      return minMs + rng() * span;
    }

    // Human-like truncated Gaussian centered at centerMs
    // Sigma = span / 4.2 puts ~96.4% of samples naturally within [minMs, maxMs]
    const sigma = span / 4.2;

    // ~12% chance of a natural slightly longer reading pause (shifted toward upper half)
    const mean = rng() < 0.12
      ? Math.min(maxMs - sigma * 0.5, centerMs + span * 0.16)
      : centerMs;

    let sample = null;
    for (let i = 0; i < 8; i++) {
      const candidate = mean + sampleStandardNormal(rng) * sigma;
      if (candidate >= minMs && candidate <= maxMs) {
        sample = candidate;
        break;
      }
    }
    if (sample === null) {
      // Fallback: triangular-ish centered sample strictly within bounds
      sample = minMs + ((rng() + rng()) / 2) * span;
    }
    return sample;
  };

  let chosen = drawOnce();

  // Anti-repetition: avoid two back-to-back delays feeling mechanically identical
  if (
    config.distribution === "human" &&
    Number.isFinite(lastDelayMs) &&
    span >= 2000 &&
    Math.abs(chosen - lastDelayMs) < span * 0.08
  ) {
    chosen = drawOnce();
  }

  // Round to nearest 100ms for natural fractional seconds without sub-frame noise
  const rounded = Math.round(chosen / 100) * 100;
  return Math.round(clamp(rounded, minMs, maxMs));
}

/**
 * Format duration compactly for toolbar badge (<= 4 ASCII chars).
 */
export function formatBadgeDuration(ms) {
  const sec = Math.max(0, Math.ceil(ms / 1000));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) {
    const min = Math.floor(sec / 60);
    return `${min}m`;
  }
  const hr = Math.floor(sec / 3600);
  return `${hr}h`;
}

/**
 * Format countdown as MM:SS or HH:MM:SS.
 */
export function formatCountdown(ms) {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  const pad = (n) => String(n).padStart(2, "0");
  if (hours > 0) {
    return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
  }
  return `${pad(minutes)}:${pad(seconds)}`;
}

/**
 * Format milliseconds into readable Chinese duration string (e.g. "32.4 秒", "2 分 15 秒").
 */
export function formatDurationZh(ms, showDecimalSeconds = true) {
  if (!Number.isFinite(ms) || ms < 0) return "0 秒";
  if (ms < 60_000) {
    const s = ms / 1000;
    const text = showDecimalSeconds && Math.abs(s - Math.round(s)) >= 0.05
      ? s.toFixed(1)
      : String(Math.round(s));
    return `${text} 秒`;
  }
  const totalSec = Math.round(ms / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;

  const parts = [];
  if (hours > 0) parts.push(`${hours} 小时`);
  if (minutes > 0) parts.push(`${minutes} 分`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds} 秒`);
  return parts.join(" ");
}

/**
 * Short compact pill label for recent delay list (e.g. "31.4s", "2m15s").
 */
export function formatShortDelay(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "0s";
  if (ms < 60_000) {
    const s = ms / 1000;
    return Math.abs(s - Math.round(s)) >= 0.05 ? `${s.toFixed(1)}s` : `${Math.round(s)}s`;
  }
  const totalSec = Math.round(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return s > 0 ? `${h}h${m}m` : (m > 0 ? `${h}h${m}m` : `${h}h`);
  return s > 0 ? `${m}m${s}s` : `${m}m`;
}

/**
 * Check if a tab URL is a supported page for auto-refresh.
 */
export function isRefreshableUrl(url) {
  if (!url || typeof url !== "string") return false;
  return /^(https?|file):\/\//i.test(url);
}

/**
 * Safely extract origin string from URL.
 */
export function getSafeOrigin(url) {
  try {
    const parsed = new URL(url);
    return parsed.origin && parsed.origin !== "null" ? parsed.origin : `${parsed.protocol}//${parsed.pathname}`;
  } catch {
    return "";
  }
}
