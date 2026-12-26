/**
 * @file app.js
 * @description Main UI controller for the SM480V BLE Tool standalone PWA.
 *
 * Connects {@link Sm480vBleManager} to the DOM: renders live 4-channel HVAC
 * manifold telemetry (LOW, HIGH, SLT, LLT), status pill, RSSI signal readout,
 * last-updated timestamp, pairing/watch controls, persisted auto-watch
 * preference, and the collapsible Debug Log with live rawHex inspection.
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
  [BleState.RECEIVING]: "Live",
  [BleState.ERROR]: "Error",
  [BleState.UNSUPPORTED]: "Unsupported",
});

/** @type {Record<string, HTMLElement | null>} */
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
  rawHexOutput: document.getElementById("raw-hex-output"),
  btnCopyHex: document.getElementById("btn-copy-hex"),
  btnSimulate: document.getElementById("btn-simulate"),
  btnClearLog: document.getElementById("btn-clear-log"),
  debugLogList: document.getElementById("debug-log-list"),
};

let frameCount = 0;
let latestRawHex = "";
let pulseTimeoutId = null;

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
 * Renders the rawHex string in the debug drawer, highlighting bytes 6–13
 * where the four Int16 telemetry fields reside.
 *
 * @param {string} rawHex
 */
function renderRawHex(rawHex) {
  if (!els.rawHexOutput) return;
  latestRawHex = rawHex;
  if (els.btnCopyHex) {
    els.btnCopyHex.disabled = !rawHex;
  }

  const bytes = rawHex.split(" ").filter(Boolean);
  els.rawHexOutput.textContent = "";

  if (bytes.length < 14) {
    els.rawHexOutput.textContent = rawHex || "Waiting for advertisement frame...";
    return;
  }

  const prefix = bytes.slice(0, 6).join(" ");
  const slice = bytes.slice(6, 14).join(" ");
  const suffix = bytes.slice(14).join(" ");

  els.rawHexOutput.append(document.createTextNode(`${prefix} `));
  const highlight = document.createElement("span");
  highlight.className = "hex-slice";
  highlight.title = "Bytes 6–13: LOW, HIGH, SLT, LLT (Int16 LE / 10)";
  highlight.textContent = slice;
  els.rawHexOutput.append(highlight);

  if (suffix) {
    els.rawHexOutput.append(document.createTextNode(` ${suffix}`));
  }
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
 * Synchronizes the header status pill and watch toggle UI with manager state.
 *
 * @param {string} state
 * @param {string} [detail]
 */
function renderState(state, detail = "") {
  if (els.statusPill && els.statusLabel) {
    els.statusPill.dataset.state = state;
    els.statusLabel.textContent = STATUS_LABELS[state] ?? state;
  }

  const isWatching = state === BleState.WATCHING || state === BleState.RECEIVING;
  if (els.toggleWatch) {
    els.toggleWatch.checked = isWatching;
    els.toggleWatch.setAttribute("aria-checked", String(isWatching));
  }

  if (els.watchSublabel) {
    if (state === BleState.RECEIVING) {
      els.watchSublabel.textContent = "Receiving live advertisements";
    } else if (state === BleState.WATCHING) {
      els.watchSublabel.textContent = "Listening for 0x5046 packets";
    } else if (state === BleState.PAIRING) {
      els.watchSublabel.textContent = "Authorizing manifold...";
    } else {
      els.watchSublabel.textContent = "Passive listen off";
    }
  }

  if (state === BleState.UNSUPPORTED) {
    showNotice(detail || "Web Bluetooth is unavailable in this browser.", "error");
    if (els.btnPair) els.btnPair.disabled = true;
    if (els.toggleWatch) els.toggleWatch.disabled = true;
  } else if (state === BleState.ERROR && detail) {
    showNotice(detail, "error");
  } else if (state === BleState.RECEIVING || state === BleState.WATCHING) {
    // Clear transient errors once watching/receiving succeeds.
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
 */
function simulateSm480vFrame() {
  const buffer = new ArrayBuffer(27);
  const view = new DataView(buffer);

  // Typical header bytes preceding telemetry offsets 6–13
  view.setUint8(0, 0x04);
  view.setUint8(1, 0x80);
  view.setUint8(2, 0x01);
  view.setUint8(3, 0x00);
  view.setUint8(4, 0x10);
  view.setUint8(5, 0x00);

  // Realistic R-410A cooling telemetry with slight jitter
  const jitter = () => Math.round((Math.random() - 0.5) * 8);
  const lowRaw = 1185 + jitter();  // ~118.5 psig
  const highRaw = 3420 + jitter(); // ~342.0 psig
  const sltRaw = 542 + jitter();   // ~54.2 °F
  const lltRaw = 968 + jitter();   // ~96.8 °F

  view.setInt16(6, lowRaw, true);
  view.setInt16(8, highRaw, true);
  view.setInt16(10, sltRaw, true);
  view.setInt16(12, lltRaw, true);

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
  }
});

els.toggleWatch?.addEventListener("change", async () => {
  const wantWatch = Boolean(els.toggleWatch.checked);
  saveAutoWatchPref(wantWatch);

  if (wantWatch) {
    const started = await bleManager.startWatching();
    if (!started) {
      els.toggleWatch.checked = false;
      els.toggleWatch.setAttribute("aria-checked", "false");
      saveAutoWatchPref(false);
    }
  } else {
    bleManager.stopWatching();
  }
});

els.btnCopyHex?.addEventListener("click", async () => {
  if (!latestRawHex || !navigator.clipboard) return;
  try {
    await navigator.clipboard.writeText(latestRawHex);
    const originalText = els.btnCopyHex.textContent;
    els.btnCopyHex.textContent = "Copied";
    window.setTimeout(() => {
      if (els.btnCopyHex) els.btnCopyHex.textContent = originalText;
    }, 1200);
  } catch {
    appendLogEntry({
      level: "warn",
      timestamp: new Date().toISOString(),
      message: "Clipboard access denied by browser.",
    });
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
    if (!started) {
      saveAutoWatchPref(false);
    }
  });
}

// Clean up active AbortController watcher when leaving the page.
window.addEventListener("pagehide", () => {
  bleManager.stopWatching({ silent: true });
});
