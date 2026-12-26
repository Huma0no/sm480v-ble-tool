/**
 * @file app.js
 * @description Main UI controller for the SM480V BLE Tool standalone PWA.
 *
 * Connects {@link Sm480vBleManager} to the DOM: renders live 4-channel HVAC
 * manifold telemetry (LOW, HIGH, SLT, LLT), status pill (including watchdog
 * reconnecting feedback), RSSI signal readout, last-updated timestamp,
 * pairing/watch controls, Screen Wake Lock management, foreground visibility
 * recovery, persisted auto-watch preference, live byte-level diff highlighting,
 * and labeled JSON snapshot copying.
 */

import {
  FIELDPIECE_COMPANY_ID,
  parseSm480vManufacturerData,
} from "./sm480v-parser.js";
import { BleState, Sm480vBleManager } from "./ble-manager.js";

const STORAGE_KEY_AUTO_WATCH = "sm480v.autoWatch";
const MAX_LOG_ENTRIES = 150;

/**
 * Human-readable status labels for the header pill.
 * @readonly
 */
const STATUS_LABELS = Object.freeze({
  [BleState.IDLE]: "Idle",
  [BleState.PAIRING]: "Pairing",
  [BleState.WATCHING]: "Watching",
  [BleState.RECONNECTING]: "Reconnecting",
  [BleState.RECEIVING]: "Live",
  [BleState.ERROR]: "Error",
  [BleState.UNSUPPORTED]: "Unsupported",
});

/**
 * Known SM480V payload byte metadata for offsets 6–13.
 * @readonly
 */
const MAPPED_BYTE_META = Object.freeze({
  6: { field: "lowPsig (LSB)", side: "low" },
  7: { field: "lowPsig (MSB)", side: "low" },
  8: { field: "highPsig (LSB)", side: "high" },
  9: { field: "highPsig (MSB)", side: "high" },
  10: { field: "sltF (LSB)", side: "low" },
  11: { field: "sltF (MSB)", side: "low" },
  12: { field: "lltF (LSB)", side: "high" },
  13: { field: "lltF (MSB)", side: "high" },
});

/** @type {Record<string, any>} */
const els = {
  statusPill: document.getElementById("status-pill"),
  statusLabel: document.getElementById("status-label"),
  rssiBars: document.getElementById("rssi-bars"),
  rssiValue: document.getElementById("rssi-value"),
  lastUpdated: document.getElementById("last-updated"),
  noticeBanner: document.getElementById("notice-banner"),
  noticeText: document.getElementById("notice-text"),
  btnPair: document.getElementById("btn-pair"),
  toggleWatch: document.getElementById("toggle-watch"),
  watchSublabel: document.getElementById("watch-sublabel"),
  toggleAcceptAll: document.getElementById("toggle-accept-all"),
  deviceNameReadout: document.getElementById("device-name-readout"),
  valLow: document.getElementById("val-low"),
  valHigh: document.getElementById("val-high"),
  valSlt: document.getElementById("val-slt"),
  valLlt: document.getElementById("val-llt"),
  cards: [
    document.getElementById("card-low"),
    document.getElementById("card-high"),
    document.getElementById("card-slt"),
    document.getElementById("card-llt"),
  ],
  frameCounter: document.getElementById("frame-counter"),
  diffCounter: document.getElementById("diff-counter"),
  rawHexOutput: document.getElementById("raw-hex-output"),
  btnCopyHex: document.getElementById("btn-copy-hex"),
  snapshotLabel: document.getElementById("snapshot-label"),
  btnCopySnapshot: document.getElementById("btn-copy-snapshot"),
  snapshotStatus: document.getElementById("snapshot-status"),
  snapshotFallback: document.getElementById("snapshot-fallback"),
  snapshotFallbackText: document.getElementById("snapshot-fallback-text"),
  btnSimulate: document.getElementById("btn-simulate"),
  btnClearLog: document.getElementById("btn-clear-log"),
  debugLogList: document.getElementById("debug-log-list"),
};

let frameCount = 0;
let latestRawHex = "";
/** @type {string[]} */
let latestBytes = [];
/** @type {string[] | null} */
let previousBytes = null;
/** @type {import("./ble-manager.js").BleTelemetryEvent | null} */
let latestReading = null;
let pulseTimeoutId = null;
let snapshotStatusTimeoutId = null;
let simTick = 0;

/** @type {WakeLockSentinel | null} */
let wakeLockSentinel = null;
let wakeLockUnsupportedLogged = false;
let lastStateDetail = "";

/**
 * Formats an ISO timestamp string to local wall-clock time (HH:MM:SS).
 *
 * @param {string} isoString
 * @returns {string}
 */
function formatClockTime(isoString) {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) {
    return "--:--:--";
  }
  return date.toLocaleTimeString([], {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

/**
 * Formats an ISO timestamp string with milliseconds for the debug log.
 *
 * @param {string} isoString
 * @returns {string}
 */
function formatLogTime(isoString) {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) {
    return "--:--:--.---";
  }
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  const ms = String(date.getMilliseconds()).padStart(3, "0");
  return `${hh}:${mm}:${ss}.${ms}`;
}

/**
 * Maps BLE RSSI in dBm to a 0–4 signal bar level.
 *
 * @param {number | null} rssi
 * @returns {number}
 */
function rssiToLevel(rssi) {
  if (typeof rssi !== "number" || Number.isNaN(rssi)) return 0;
  if (rssi >= -60) return 4;
  if (rssi >= -72) return 3;
  if (rssi >= -84) return 2;
  return 1;
}

/**
 * Displays or hides the top alert notice banner.
 *
 * @param {string | null} message
 * @param {"error" | "warn"} [variant="error"]
 */
function showNotice(message, variant = "error") {
  if (!els.noticeBanner || !els.noticeText) return;
  if (!message) {
    els.noticeBanner.hidden = true;
    els.noticeText.textContent = "";
    return;
  }
  els.noticeBanner.dataset.variant = variant;
  els.noticeText.textContent = message;
  els.noticeBanner.hidden = false;
}

/**
 * Copies text to the clipboard using the async Clipboard API when permitted,
 * falling back to an offscreen textarea and `document.execCommand("copy")`.
 *
 * @param {string} text
 * @returns {Promise<boolean>} True if copying succeeded.
 */
async function copyTextToClipboard(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy textarea copy fallback.
    }
  }

  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.top = "-9999px";
    textarea.style.left = "-9999px";
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return Boolean(ok);
  } catch {
    return false;
  }
}

/**
 * Displays a brief inline confirmation or warning message beneath the snapshot bar.
 *
 * @param {string} message
 * @param {"ok" | "warn"} [variant="ok"]
 */
function showSnapshotStatus(message, variant = "ok") {
  if (!els.snapshotStatus) return;
  els.snapshotStatus.textContent = message;
  els.snapshotStatus.dataset.variant = variant;
  els.snapshotStatus.hidden = false;

  window.clearTimeout(snapshotStatusTimeoutId);
  snapshotStatusTimeoutId = window.setTimeout(() => {
    if (els.snapshotStatus) {
      els.snapshotStatus.hidden = true;
    }
  }, 2400);
}

/**
 * Builds a structured JSON snapshot of the latest received SM480V frame for
 * bench reverse-engineering notes.
 *
 * @returns {object | null}
 */
function buildSnapshotPayload() {
  if (!latestReading) return null;

  return {
    label: (els.snapshotLabel?.value || "").trim(),
    timestamp: latestReading.timestamp,
    rssi: latestReading.rssi,
    rawHex: latestReading.rawHex,
    bytes: latestBytes.slice(),
    parsed: {
      lowPsig: latestReading.lowPsig,
      highPsig: latestReading.highPsig,
      sltF: latestReading.sltF,
      lltF: latestReading.lltF,
    },
  };
}

/**
 * Renders the rawHex byte array as an indexed grid (00–26), highlighting
 * bytes that changed compared to the previous frame while preserving low/high
 * visual markers for already-mapped telemetry offsets 6–13.
 *
 * @param {string} rawHex
 */
function renderRawHex(rawHex) {
  if (!els.rawHexOutput) return;

  latestRawHex = rawHex;
  const bytes = rawHex.split(" ").filter(Boolean);
  latestBytes = bytes;

  if (els.btnCopyHex) {
    els.btnCopyHex.disabled = bytes.length === 0;
  }
  if (els.btnCopySnapshot) {
    els.btnCopySnapshot.disabled = bytes.length === 0 || !latestReading;
  }

  els.rawHexOutput.textContent = "";

  if (bytes.length === 0) {
    const placeholder = document.createElement("span");
    placeholder.className = "raw-hex-placeholder";
    placeholder.textContent = "Waiting for advertisement frame...";
    els.rawHexOutput.append(placeholder);
    if (els.diffCounter) els.diffCounter.hidden = true;
    return;
  }

  const hasPrevious = Array.isArray(previousBytes);
  let changedCount = 0;
  const fragment = document.createDocumentFragment();

  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i];
    const prevByte = hasPrevious ? previousBytes[i] : undefined;
    const isChanged = hasPrevious && prevByte !== byte;
    if (isChanged) {
      changedCount += 1;
    }

    const mapped = MAPPED_BYTE_META[i];
    const indexText = String(i).padStart(2, "0");

    const cell = document.createElement("span");
    cell.className = "byte-cell";
    cell.dataset.index = indexText;
    cell.dataset.changed = String(isChanged);

    if (mapped) {
      cell.classList.add(mapped.side === "low" ? "is-mapped-low" : "is-mapped-high");
    }
    if (isChanged) {
      cell.classList.add("is-changed");
    }

    const roleLabel = mapped ? mapped.field : "unknown";
    const diffLabel = isChanged
      ? ` — changed from ${prevByte ?? "n/a"} to ${byte}`
      : "";
    cell.title = `Byte ${indexText} (${roleLabel})${diffLabel}`;

    const idxEl = document.createElement("span");
    idxEl.className = "byte-idx";
    idxEl.textContent = indexText;

    const valEl = document.createElement("span");
    valEl.className = "byte-val";
    valEl.textContent = byte;

    cell.append(idxEl, valEl);
    fragment.append(cell);
  }

  els.rawHexOutput.append(fragment);

  if (els.diffCounter) {
    els.diffCounter.hidden = false;
    if (!hasPrevious) {
      els.diffCounter.textContent = "Initial frame";
      els.diffCounter.dataset.zero = "true";
    } else {
      els.diffCounter.textContent = `${changedCount} changed`;
      els.diffCounter.dataset.zero = String(changedCount === 0);
    }
  }

  // Persist current byte array in memory for next frame diffing.
  previousBytes = bytes.slice();
}

/**
 * Appends a single timestamped entry to the collapsible Debug Log.
 *
 * @param {{ level: string, message: string, timestamp: string, rawHex?: string }} entry
 */
function appendLogEntry(entry) {
  if (!els.debugLogList) return;

  const li = document.createElement("li");
  li.className = "log-item";

  const line = document.createElement("div");
  line.className = "log-line";

  const timeEl = document.createElement("span");
  timeEl.className = "log-time";
  timeEl.textContent = formatLogTime(entry.timestamp);

  const badgeEl = document.createElement("span");
  badgeEl.className = "log-badge";
  badgeEl.dataset.level = entry.level || "info";
  badgeEl.textContent = entry.level || "info";

  const msgEl = document.createElement("span");
  msgEl.className = "log-msg";
  msgEl.textContent = entry.message;

  line.append(timeEl, badgeEl, msgEl);
  li.append(line);

  if (entry.rawHex) {
    const hexEl = document.createElement("div");
    hexEl.className = "log-hex";
    hexEl.textContent = `HEX: ${entry.rawHex}`;
    li.append(hexEl);
  }

  els.debugLogList.prepend(li);

  while (els.debugLogList.children.length > MAX_LOG_ENTRIES) {
    els.debugLogList.removeChild(els.debugLogList.lastElementChild);
  }
}

/**
 * Updates the 4 telemetry cards, RSSI display, last-updated time, and live rawHex.
 *
 * @param {import("./ble-manager.js").BleTelemetryEvent} reading
 */
function renderReading(reading) {
  frameCount += 1;
  latestReading = reading;

  const outputs = [
    [els.valLow, reading.lowPsig],
    [els.valHigh, reading.highPsig],
    [els.valSlt, reading.sltF],
    [els.valLlt, reading.lltF],
  ];

  for (const [el, value] of outputs) {
    if (!el) continue;
    el.textContent = value.toFixed(1);
    el.dataset.empty = "false";
  }

  if (els.rssiValue) {
    els.rssiValue.textContent =
      typeof reading.rssi === "number" ? `${reading.rssi} dBm` : "-- dBm";
  }
  if (els.rssiBars) {
    els.rssiBars.dataset.level = String(rssiToLevel(reading.rssi));
  }

  if (els.lastUpdated) {
    els.lastUpdated.textContent = formatClockTime(reading.timestamp);
    els.lastUpdated.setAttribute("datetime", reading.timestamp);
  }

  if (els.deviceNameReadout && reading.deviceName) {
    els.deviceNameReadout.textContent = reading.deviceName;
  }

  if (els.frameCounter) {
    els.frameCounter.textContent = `${frameCount} ${frameCount === 1 ? "frame" : "frames"}`;
  }

  renderRawHex(reading.rawHex);

  // Brief border pulse to confirm fresh packet arrival in outdoor viewing.
  for (const card of els.cards) {
    if (card) card.classList.add("is-updated");
  }
  window.clearTimeout(pulseTimeoutId);
  pulseTimeoutId = window.setTimeout(() => {
    for (const card of els.cards) {
      if (card) card.classList.remove("is-updated");
    }
  }, 220);
}

/**
 * Returns true if a Screen Wake Lock sentinel is currently held and active.
 *
 * @returns {boolean}
 */
function hasActiveWakeLock() {
  return Boolean(wakeLockSentinel && !wakeLockSentinel.released);
}

/**
 * Returns true if the Auto-connect / Watch toggle is currently ON.
 *
 * @returns {boolean}
 */
function isWatchToggleEnabled() {
  return Boolean(els.toggleWatch?.checked) || bleManager.isWatching;
}

/**
 * Updates the watch toggle sublabel based on current BLE state and Wake Lock status.
 *
 * @param {string} state
 * @param {string} [detail]
 */
function updateWatchSublabel(state, detail = "") {
  if (!els.watchSublabel) return;
  const wakeSuffix = hasActiveWakeLock() ? " · Wake Lock on" : "";

  if (state === BleState.RECEIVING) {
    els.watchSublabel.textContent = `Receiving live ads${wakeSuffix}`;
  } else if (state === BleState.WATCHING) {
    els.watchSublabel.textContent = `Listening for 0x5046${wakeSuffix}`;
  } else if (state === BleState.RECONNECTING) {
    els.watchSublabel.textContent = detail || "Restarting BLE watcher...";
  } else if (state === BleState.PAIRING) {
    els.watchSublabel.textContent = "Authorizing manifold...";
  } else {
    els.watchSublabel.textContent = "Passive listen off";
  }
}

/**
 * Requests a Screen Wake Lock (`navigator.wakeLock.request("screen")`) when
 * supported and the document is visible. Logs acquisition and automatic release
 * events in the Debug Log.
 *
 * @returns {Promise<boolean>} True if a wake lock is active.
 */
async function acquireWakeLock() {
  const supported =
    typeof navigator !== "undefined" &&
    "wakeLock" in navigator &&
    typeof navigator.wakeLock?.request === "function";

  if (!supported) {
    if (!wakeLockUnsupportedLogged) {
      wakeLockUnsupportedLogged = true;
      appendLogEntry({
        level: "info",
        timestamp: new Date().toISOString(),
        message: "Screen Wake Lock API not supported in this browser.",
      });
    }
    return false;
  }

  if (document.visibilityState !== "visible") {
    return false;
  }

  if (hasActiveWakeLock()) {
    return true;
  }

  try {
    const sentinel = await navigator.wakeLock.request("screen");

    // If watching was turned off while awaiting request(), release immediately.
    if (!isWatchToggleEnabled()) {
      await sentinel.release();
      return false;
    }

    wakeLockSentinel = sentinel;
    sentinel.addEventListener("release", () => {
      if (wakeLockSentinel === sentinel) {
        wakeLockSentinel = null;
      }
      updateWatchSublabel(bleManager.state, lastStateDetail);
      appendLogEntry({
        level: "info",
        timestamp: new Date().toISOString(),
        message: "Screen Wake Lock released.",
      });
    });

    updateWatchSublabel(bleManager.state, lastStateDetail);
    appendLogEntry({
      level: "info",
      timestamp: new Date().toISOString(),
      message: "Screen Wake Lock acquired.",
    });
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendLogEntry({
      level: "warn",
      timestamp: new Date().toISOString(),
      message: `Screen Wake Lock request failed: ${message}`,
    });
    return false;
  }
}

/**
 * Releases any active Screen Wake Lock sentinel cleanly.
 *
 * @returns {Promise<void>}
 */
async function releaseWakeLock() {
  const sentinel = wakeLockSentinel;
  wakeLockSentinel = null;
  if (!sentinel || sentinel.released) {
    updateWatchSublabel(bleManager.state, lastStateDetail);
    return;
  }

  try {
    await sentinel.release();
  } catch {
    // Ignore errors if the browser already released the sentinel.
  }
  updateWatchSublabel(bleManager.state, lastStateDetail);
}

/**
 * Synchronizes the header status pill and watch toggle UI with manager state.
 *
 * @param {string} state
 * @param {string} [detail]
 */
function renderState(state, detail = "") {
  lastStateDetail = detail;

  if (els.statusPill && els.statusLabel) {
    els.statusPill.dataset.state = state;
    els.statusLabel.textContent = STATUS_LABELS[state] ?? state;
  }

  const isWatching =
    state === BleState.WATCHING ||
    state === BleState.RECEIVING ||
    state === BleState.RECONNECTING;

  if (els.toggleWatch) {
    els.toggleWatch.checked = isWatching;
    els.toggleWatch.setAttribute("aria-checked", String(isWatching));
  }

  updateWatchSublabel(state, detail);

  if (state === BleState.UNSUPPORTED) {
    showNotice(detail || "Web Bluetooth is unavailable in this browser.", "error");
    if (els.btnPair) els.btnPair.disabled = true;
    if (els.toggleWatch) els.toggleWatch.disabled = true;
    void releaseWakeLock();
  } else if (state === BleState.ERROR && detail) {
    showNotice(detail, "error");
    void releaseWakeLock();
  } else if (state === BleState.IDLE) {
    void releaseWakeLock();
  } else if (
    state === BleState.RECEIVING ||
    state === BleState.WATCHING ||
    state === BleState.RECONNECTING
  ) {
    // Clear transient errors once watching/reconnecting/receiving is active.
    if (bleManager.support.reason) {
      showNotice(bleManager.support.reason, "warn");
    } else {
      showNotice(null);
    }
  }
}

/**
 * Persists the user's auto-watch preference in localStorage safely.
 *
 * @param {boolean} enabled
 */
function saveAutoWatchPref(enabled) {
  try {
    window.localStorage.setItem(STORAGE_KEY_AUTO_WATCH, enabled ? "1" : "0");
  } catch {
    // Ignore storage errors in restricted/private contexts.
  }
}

/**
 * Reads the persisted auto-watch preference.
 *
 * @returns {boolean}
 */
function loadAutoWatchPref() {
  try {
    return window.localStorage.getItem(STORAGE_KEY_AUTO_WATCH) === "1";
  } catch {
    return false;
  }
}

/**
 * Generates a realistic 27-byte Fieldpiece SM480V manufacturerData buffer and
 * runs it through `parseSm480vManufacturerData` for offline UI/parser testing.
 * Varies both mapped telemetry bytes (6–13) and sample unknown offsets (3, 16, 22)
 * on successive clicks to verify live byte-diff highlighting.
 */
function simulateSm480vFrame() {
  simTick += 1;
  const buffer = new ArrayBuffer(27);
  const view = new DataView(buffer);

  // Typical header bytes preceding telemetry offsets 6–13
  view.setUint8(0, 0x04);
  view.setUint8(1, 0x80);
  view.setUint8(2, 0x01);
  view.setUint8(3, simTick % 2 === 0 ? 0x02 : 0x00);
  view.setUint8(4, 0x10);
  view.setUint8(5, 0x00);

  // Realistic R-410A cooling telemetry with deterministic delta + slight jitter
  const jitter = () => Math.round((Math.random() - 0.5) * 8);
  const lowRaw = 1185 + (simTick % 5) + jitter();  // ~118.5 psig
  const highRaw = 3420 + (simTick % 7) + jitter(); // ~342.0 psig
  const sltRaw = 542 + (simTick % 3) + jitter();   // ~54.2 °F
  const lltRaw = 968 + (simTick % 4) + jitter();   // ~96.8 °F

  view.setInt16(6, lowRaw, true);
  view.setInt16(8, highRaw, true);
  view.setInt16(10, sltRaw, true);
  view.setInt16(12, lltRaw, true);

  // Sample unknown trailing bytes (14–26) with rolling sequence & status bits
  view.setUint8(14, 0x0a);
  view.setUint8(16, simTick & 0xff);
  view.setUint8(22, simTick % 3 === 0 ? 0x05 : 0x01);
  view.setUint8(26, 0x7f);

  const parsed = parseSm480vManufacturerData(view);
  const simulatedRssi = -58 + Math.round((Math.random() - 0.5) * 10);

  renderReading({
    ...parsed,
    rssi: simulatedRssi,
    deviceName: "SM480V (Simulated)",
    deviceId: "sim-sm480v",
  });

  if (els.statusPill && els.statusLabel && bleManager.state === BleState.IDLE) {
    els.statusPill.dataset.state = BleState.RECEIVING;
    els.statusLabel.textContent = STATUS_LABELS[BleState.RECEIVING];
  }

  appendLogEntry({
    level: "data",
    timestamp: parsed.timestamp,
    message: `SIM 0x${FIELDPIECE_COMPANY_ID.toString(16).toUpperCase()} (${simulatedRssi} dBm) | LOW ${parsed.lowPsig.toFixed(1)} psig | HIGH ${parsed.highPsig.toFixed(1)} psig | SLT ${parsed.sltF.toFixed(1)} °F | LLT ${parsed.lltF.toFixed(1)} °F`,
    rawHex: parsed.rawHex,
  });
}

// Initialize telemetry outputs as empty placeholders.
for (const el of [els.valLow, els.valHigh, els.valSlt, els.valLlt]) {
  if (el) el.dataset.empty = "true";
}

const bleManager = new Sm480vBleManager({
  onStateChange: renderState,
  onReading: renderReading,
  onLog: appendLogEntry,
});

// Reflect initial capability check in the UI.
if (!bleManager.support.supported) {
  renderState(BleState.UNSUPPORTED, bleManager.support.reason ?? "");
} else {
  renderState(BleState.IDLE);
  if (bleManager.support.reason) {
    showNotice(bleManager.support.reason, "warn");
  }
  appendLogEntry({
    level: "info",
    timestamp: new Date().toISOString(),
    message: `Ready. Waiting for Fieldpiece Company ID 0x${FIELDPIECE_COMPANY_ID.toString(16).toUpperCase()} advertisements.`,
  });
}

// Wire controls.
els.btnPair?.addEventListener("click", async () => {
  const acceptAllDevices = Boolean(els.toggleAcceptAll?.checked);
  const device = await bleManager.pairDevice({
    acceptAllDevices,
    autoWatch: true,
  });

  if (device) {
    if (els.deviceNameReadout) {
      els.deviceNameReadout.textContent = device.name || `ID: ${device.id.slice(0, 12)}`;
    }
    saveAutoWatchPref(true);
    if (bleManager.isWatching) {
      void acquireWakeLock();
    }
  }
});

els.toggleWatch?.addEventListener("change", async () => {
  const wantWatch = Boolean(els.toggleWatch.checked);
  saveAutoWatchPref(wantWatch);

  if (wantWatch) {
    const started = await bleManager.startWatching();
    if (started) {
      void acquireWakeLock();
    } else {
      els.toggleWatch.checked = false;
      els.toggleWatch.setAttribute("aria-checked", "false");
      saveAutoWatchPref(false);
      void releaseWakeLock();
    }
  } else {
    bleManager.stopWatching();
    void releaseWakeLock();
  }
});

els.btnCopyHex?.addEventListener("click", async () => {
  if (!latestRawHex) return;
  const copied = await copyTextToClipboard(latestRawHex);
  if (copied) {
    els.btnCopyHex.textContent = "Copied!";
    window.setTimeout(() => {
      if (els.btnCopyHex) els.btnCopyHex.textContent = "Copy Hex";
    }, 1400);
  } else {
    appendLogEntry({
      level: "warn",
      timestamp: new Date().toISOString(),
      message: "Clipboard access denied by browser.",
    });
  }
});

els.btnCopySnapshot?.addEventListener("click", async () => {
  const snapshot = buildSnapshotPayload();
  if (!snapshot) return;

  const json = JSON.stringify(snapshot, null, 2);
  const copied = await copyTextToClipboard(json);

  if (copied) {
    if (els.snapshotFallback) els.snapshotFallback.hidden = true;
    els.btnCopySnapshot.textContent = "Copied!";
    showSnapshotStatus(
      snapshot.label ? `Copied! (${snapshot.label})` : "Copied!",
      "ok"
    );
    window.setTimeout(() => {
      if (els.btnCopySnapshot) els.btnCopySnapshot.textContent = "Copy Snapshot";
    }, 1600);
    appendLogEntry({
      level: "info",
      timestamp: new Date().toISOString(),
      message: snapshot.label
        ? `Copied JSON snapshot ("${snapshot.label}").`
        : "Copied JSON snapshot.",
    });
  } else {
    if (els.snapshotFallback && els.snapshotFallbackText) {
      els.snapshotFallbackText.value = json;
      els.snapshotFallback.hidden = false;
      els.snapshotFallbackText.focus();
      els.snapshotFallbackText.select();
    }
    showSnapshotStatus("Clipboard blocked — copy JSON below", "warn");
    appendLogEntry({
      level: "warn",
      timestamp: new Date().toISOString(),
      message: "Clipboard restricted; displayed snapshot JSON for manual copy.",
    });
  }
});

els.snapshotLabel?.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && els.btnCopySnapshot && !els.btnCopySnapshot.disabled) {
    event.preventDefault();
    els.btnCopySnapshot.click();
  }
});

els.btnSimulate?.addEventListener("click", () => {
  simulateSm480vFrame();
});

els.btnClearLog?.addEventListener("click", () => {
  if (els.debugLogList) {
    els.debugLogList.textContent = "";
  }
});

// Attempt automatic passive resume if the user previously enabled Auto-connect / Watch.
if (bleManager.support.supported && loadAutoWatchPref()) {
  appendLogEntry({
    level: "info",
    timestamp: new Date().toISOString(),
    message: "Auto-connect enabled: checking previously authorized BLE devices...",
  });
  bleManager.startWatching().then((started) => {
    if (started) {
      void acquireWakeLock();
    } else {
      saveAutoWatchPref(false);
    }
  });
}

// Recover Wake Lock and restart BLE advertisement watcher when returning to foreground.
document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState !== "visible") {
    return;
  }

  if (!isWatchToggleEnabled()) {
    return;
  }

  appendLogEntry({
    level: "info",
    timestamp: new Date().toISOString(),
    message: "Tab visible again — re-checking BLE watcher and Wake Lock.",
  });

  void acquireWakeLock();

  if (bleManager.isWatching) {
    await bleManager.restartWatching({ reason: "visibility", force: true });
  } else if (els.toggleWatch?.checked) {
    await bleManager.startWatching();
  }
});

// Clean up active AbortController watcher, watchdog, and Wake Lock when leaving the page.
window.addEventListener("pagehide", () => {
  bleManager.stopWatching({ silent: true });
  void releaseWakeLock();
});
