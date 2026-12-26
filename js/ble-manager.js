/**
 * @file ble-manager.js
 * @description Web Bluetooth manager for passive, connectionless Fieldpiece
 * SM480V telemetry reception via BLE `manufacturerData` advertisements.
 *
 * Handles:
 * - Web Bluetooth API and secure context capability detection
 * - One-time device authorization via `navigator.bluetooth.requestDevice()`
 * - Passive listening / auto-reconnect via `navigator.bluetooth.getDevices()`
 *   and `device.watchAdvertisements()` with clean `AbortController` teardown
 * - 6-second inactivity watchdog with periodic 2-second checks, overlap guard,
 *   and backoff to recover from Chrome Android BLE advertisement stalls
 * - Parsing `advertisementreceived` frames with `parseSm480vManufacturerData`
 * - Lifecycle state notifications and structured diagnostic logging
 */

import {
  FIELDPIECE_COMPANY_ID,
  parseSm480vManufacturerData,
  dataViewToHex,
} from "./sm480v-parser.js";

/**
 * Default watchdog timing constants (milliseconds).
 * @readonly
 */
export const WATCHDOG_DEFAULTS = Object.freeze({
  CHECK_INTERVAL_MS: 2000,
  STALE_THRESHOLD_MS: 6000,
  MAX_BACKOFF_MS: 30000,
  RESTART_SETTLE_MS: 100,
});

/**
 * Lifecycle states emitted by {@link Sm480vBleManager}.
 * @readonly
 * @enum {string}
 */
export const BleState = Object.freeze({
  IDLE: "idle",
  PAIRING: "pairing",
  WATCHING: "watching",
  RECONNECTING: "reconnecting",
  RECEIVING: "receiving",
  ERROR: "error",
  UNSUPPORTED: "unsupported",
});

/**
 * @typedef {Object} BleSupportReport
 * @property {boolean} supported - True if Web Bluetooth API is available in a secure context.
 * @property {boolean} isSecureContext - True if running over HTTPS or localhost.
 * @property {boolean} hasBluetooth - True if `navigator.bluetooth` exists.
 * @property {boolean} canGetDevices - True if `navigator.bluetooth.getDevices` is available.
 * @property {boolean} canWatchAdvertisements - True if `BluetoothDevice.prototype.watchAdvertisements` is available.
 * @property {string | null} reason - Human-readable explanation if support is missing or partial.
 */

/**
 * @typedef {Object} BleTelemetryEvent
 * @property {number} lowPsig - Suction pressure (psig).
 * @property {number} highPsig - Liquid pressure (psig).
 * @property {number | null} sltF - Suction line temperature (°F) or null if disconnected.
 * @property {number | null} lltF - Liquid line temperature (°F) or null if disconnected.
 * @property {number | null} oddbF - Outdoor dry bulb temperature (°F) or null if disconnected.
 * @property {number | null} vacuumFlag - Raw vacuum mode flag byte (0x00 = vacuum mode).
 * @property {number | null} microns - Vacuum reading in microns (μm) when in vacuum mode, else null.
 * @property {number | null} refrigerantId - Raw refrigerant ID byte.
 * @property {string | null} refrigerant - Refrigerant name (e.g., "R-32", "Unknown (0xXX)").
 * @property {string[]} bytes - Array of uppercase two-character hex byte strings.
 * @property {string} rawHex - Uppercase space-separated hex payload.
 * @property {string} timestamp - ISO-8601 UTC timestamp.
 * @property {number | null} rssi - Received Signal Strength Indicator in dBm.
 * @property {string} deviceName - Advertised device name or fallback label.
 * @property {string} deviceId - Web Bluetooth device identifier.
 */

/**
 * @typedef {Object} BleLogEntry
 * @property {"info" | "warn" | "error" | "data"} level - Severity/category.
 * @property {string} message - Diagnostic message.
 * @property {string} timestamp - ISO-8601 UTC timestamp.
 * @property {string} [rawHex] - Optional raw hex frame associated with the event.
 */

/**
 * Checks Web Bluetooth availability, secure context status, and advertisement
 * watching capabilities in the current browser runtime.
 *
 * @returns {BleSupportReport} Detailed capability report.
 */
export function checkWebBluetoothSupport() {
  const isSecureContext =
    typeof window !== "undefined" ? Boolean(window.isSecureContext) : false;
  const hasBluetooth =
    typeof navigator !== "undefined" && "bluetooth" in navigator && Boolean(navigator.bluetooth);

  const canGetDevices =
    hasBluetooth && typeof navigator.bluetooth.getDevices === "function";

  const canWatchAdvertisements =
    typeof BluetoothDevice !== "undefined" &&
    typeof BluetoothDevice.prototype?.watchAdvertisements === "function";

  if (!isSecureContext) {
    return {
      supported: false,
      isSecureContext,
      hasBluetooth,
      canGetDevices,
      canWatchAdvertisements,
      reason:
        "Web Bluetooth requires a secure context (HTTPS or localhost). Serve this tool via GitHub Pages, Tailscale Funnel, or localhost.",
    };
  }

  if (!hasBluetooth) {
    return {
      supported: false,
      isSecureContext,
      hasBluetooth,
      canGetDevices,
      canWatchAdvertisements,
      reason:
        "Web Bluetooth is not supported in this browser. Use Chrome on Android, ChromeOS, macOS, or Windows.",
    };
  }

  if (!canGetDevices || !canWatchAdvertisements) {
    return {
      supported: true,
      isSecureContext,
      hasBluetooth,
      canGetDevices,
      canWatchAdvertisements,
      reason:
        "Background advertisement watching or getDevices() is restricted. Enable chrome://flags/#enable-web-bluetooth-new-permissions-backend in Chrome.",
    };
  }

  return {
    supported: true,
    isSecureContext,
    hasBluetooth,
    canGetDevices,
    canWatchAdvertisements,
    reason: null,
  };
}

/**
 * Manages pairing, passive advertisement monitoring, and inactivity watchdog
 * recovery for Fieldpiece SM480V digital manifolds using Web Bluetooth.
 */
export class Sm480vBleManager {
  /**
   * @param {Object} [options]
   * @param {(state: string, detail?: string) => void} [options.onStateChange] - Invoked on BLE state transitions.
   * @param {(reading: BleTelemetryEvent) => void} [options.onReading] - Invoked when a valid SM480V frame is decoded.
   * @param {(entry: BleLogEntry) => void} [options.onLog] - Invoked for diagnostic log entries.
   * @param {number} [options.watchdogCheckIntervalMs=2000] - Periodic watchdog check interval in ms.
   * @param {number} [options.watchdogStaleMs=6000] - Inactivity timeout in ms before restarting watcher.
   * @param {number} [options.watchdogMaxBackoffMs=30000] - Maximum backoff delay between consecutive restarts.
   * @param {number} [options.restartSettleMs=100] - Brief delay between abort and re-watch for Android BLE stack cleanup.
   */
  constructor({
    onStateChange,
    onReading,
    onLog,
    watchdogCheckIntervalMs = WATCHDOG_DEFAULTS.CHECK_INTERVAL_MS,
    watchdogStaleMs = WATCHDOG_DEFAULTS.STALE_THRESHOLD_MS,
    watchdogMaxBackoffMs = WATCHDOG_DEFAULTS.MAX_BACKOFF_MS,
    restartSettleMs = WATCHDOG_DEFAULTS.RESTART_SETTLE_MS,
  } = {}) {
    this._onStateChange = typeof onStateChange === "function" ? onStateChange : () => {};
    this._onReading = typeof onReading === "function" ? onReading : () => {};
    this._onLog = typeof onLog === "function" ? onLog : () => {};

    this._watchdogCheckIntervalMs = watchdogCheckIntervalMs;
    this._watchdogStaleMs = watchdogStaleMs;
    this._watchdogMaxBackoffMs = watchdogMaxBackoffMs;
    this._restartSettleMs = restartSettleMs;

    /** @type {string} */
    this._state = BleState.IDLE;

    /** @type {Map<string, BluetoothDevice>} */
    this._knownDevices = new Map();

    /** @type {Map<string, { device: BluetoothDevice, listener: (event: Event) => void }>} */
    this._activeWatchers = new Map();

    /** @type {AbortController | null} */
    this._watchAbortController = null;

    /** @type {boolean} */
    this._isWatching = false;

    /** @type {boolean} */
    this._isRestarting = false;

    /** @type {number | null} */
    this._lastFrameAt = null;

    /** @type {number | null} */
    this._watchStartedAt = null;

    /** @type {number} */
    this._lastRestartAt = 0;

    /** @type {number} */
    this._consecutiveRestartsWithoutFrame = 0;

    /** @type {number} */
    this._consecutiveRestartFailures = 0;

    /** @type {ReturnType<typeof setInterval> | null} */
    this._watchdogTimerId = null;

    this._support = checkWebBluetoothSupport();
    if (!this._support.supported) {
      this._setState(BleState.UNSUPPORTED, this._support.reason ?? "Web Bluetooth unavailable.");
    }
  }

  /**
   * Current BLE manager state.
   * @returns {string}
   */
  get state() {
    return this._state;
  }

  /**
   * True if advertisement watching is currently active.
   * @returns {boolean}
   */
  get isWatching() {
    return this._isWatching;
  }

  /**
   * Cached browser support report.
   * @returns {BleSupportReport}
   */
  get support() {
    return this._support;
  }

  /**
   * Epoch timestamp (ms) of the latest received 0x5046 frame, or null if none yet.
   * @returns {number | null}
   */
  get lastFrameAt() {
    return this._lastFrameAt;
  }

  /**
   * Performs one-time user-initiated BLE device authorization via
   * `navigator.bluetooth.requestDevice()`.
   *
   * By default filters for Fieldpiece company ID `0x5046`, with an optional
   * `acceptAllDevices: true` fallback for field testing.
   *
   * @param {Object} [options]
   * @param {boolean} [options.acceptAllDevices=false] - Use acceptAllDevices fallback instead of company ID filter.
   * @param {boolean} [options.autoWatch=true] - Immediately begin watching advertisements after pairing.
   * @returns {Promise<BluetoothDevice | null>} The authorized device, or null if canceled/failed.
   */
  async pairDevice({ acceptAllDevices = false, autoWatch = true } = {}) {
    this._support = checkWebBluetoothSupport();
    if (!this._support.supported) {
      this._setState(BleState.UNSUPPORTED, this._support.reason ?? "Web Bluetooth unavailable.");
      this._log("error", this._support.reason ?? "Web Bluetooth unavailable.");
      return null;
    }

    const previousState = this._state;
    this._setState(BleState.PAIRING, "Waiting for device selection...");

    /** @type {RequestDeviceOptions} */
    const requestOptions = acceptAllDevices
      ? {
          acceptAllDevices: true,
          optionalManufacturerData: [FIELDPIECE_COMPANY_ID],
        }
      : {
          filters: [{ manufacturerData: [{ companyIdentifier: FIELDPIECE_COMPANY_ID }] }],
          optionalManufacturerData: [FIELDPIECE_COMPANY_ID],
        };

    this._log(
      "info",
      acceptAllDevices
        ? "Requesting BLE device (acceptAllDevices fallback, optional 0x5046)..."
        : "Requesting BLE device filtered by Fieldpiece Company ID 0x5046..."
    );

    try {
      const device = await navigator.bluetooth.requestDevice(requestOptions);
      this._knownDevices.set(device.id, device);
      this._log(
        "info",
        `Authorized device "${device.name || "Unnamed BLE Device"}" (id: ${device.id}).`
      );

      if (autoWatch) {
        await this.startWatching();
      } else {
        this._setState(this._isWatching ? BleState.WATCHING : BleState.IDLE);
      }

      return device;
    } catch (error) {
      if (error && error.name === "NotFoundError") {
        this._log("warn", "Device pairing canceled or no matching SM480V found.");
        this._setState(
          previousState === BleState.RECEIVING ||
            previousState === BleState.WATCHING ||
            previousState === BleState.RECONNECTING
            ? previousState
            : BleState.IDLE
        );
        return null;
      }

      const message = error instanceof Error ? error.message : String(error);
      this._log("error", `Pairing failed: ${message}`);
      this._setState(BleState.ERROR, message);
      return null;
    }
  }

  /**
   * Starts passive advertisement watching on all authorized devices retrieved
   * from `navigator.bluetooth.getDevices()` and any devices paired during this
   * session. Arms the 6-second inactivity watchdog with 2-second periodic checks.
   *
   * @returns {Promise<boolean>} True if at least one device watcher is active.
   */
  async startWatching() {
    this._support = checkWebBluetoothSupport();
    if (!this._support.supported) {
      this._setState(BleState.UNSUPPORTED, this._support.reason ?? "Web Bluetooth unavailable.");
      this._log("error", this._support.reason ?? "Web Bluetooth unavailable.");
      return false;
    }

    // Stop any previous watch cycle and watchdog cleanly before starting.
    this.stopWatching({ silent: true });

    const devices = await this._collectAuthorizedDevices();

    if (devices.length === 0) {
      this._log(
        "warn",
        "No authorized SM480V devices found. Tap 'Pair SM480V' once to grant browser permission."
      );
      this._setState(BleState.IDLE, "No paired devices yet.");
      return false;
    }

    this._isWatching = true;
    this._watchStartedAt = Date.now();
    this._lastRestartAt = 0;
    this._consecutiveRestartsWithoutFrame = 0;
    this._consecutiveRestartFailures = 0;
    this._setState(BleState.WATCHING, `Watching ${devices.length} device(s)...`);

    const watchedCount = await this._attachWatchers(devices);

    // Bail out safely if stopWatching() was called while awaiting watchAdvertisements().
    if (!this._isWatching) {
      return false;
    }

    if (watchedCount === 0) {
      this.stopWatching({ silent: true });
      const msg =
        "Unable to watch advertisements. Verify Bluetooth is enabled and check chrome://flags/#enable-web-bluetooth-new-permissions-backend.";
      this._setState(BleState.ERROR, msg);
      return false;
    }

    this._startWatchdog();
    return true;
  }

  /**
   * Cleanly aborts the active `AbortController`, detaches listeners, and restarts
   * `device.watchAdvertisements({ signal })` to recover from stalled Chrome
   * Android BLE scans or tab backgrounding.
   *
   * Includes an overlap guard and Bluetooth adapter availability check.
   *
   * @param {Object} [options]
   * @param {string} [options.reason="manual"] - Diagnostic reason ("watchdog", "visibility", or "manual").
   * @param {boolean} [options.force=false] - Restart immediately even if recently restarted.
   * @returns {Promise<boolean>} True if at least one watcher was restarted.
   */
  async restartWatching({ reason = "manual", force = false } = {}) {
    if (!this._isWatching) {
      return false;
    }

    if (this._isRestarting) {
      return false;
    }

    const now = Date.now();
    if (!force && this._lastRestartAt > 0 && now - this._lastRestartAt < this._watchdogCheckIntervalMs) {
      return false;
    }

    this._isRestarting = true;
    this._lastRestartAt = now;

    try {
      const btAvailable = await this._isBluetoothAdapterAvailable();
      if (!btAvailable) {
        this._consecutiveRestartFailures += 1;
        this._log(
          "warn",
          "Bluetooth adapter is turned off or unavailable — delaying watcher restart."
        );
        if (this._isWatching) {
          this._setState(BleState.RECONNECTING, "Waiting for Bluetooth adapter...");
        }
        return false;
      }

      if (reason === "watchdog") {
        const elapsedSec = Math.round(
          (now - Math.max(this._lastFrameAt ?? 0, this._watchStartedAt ?? now)) / 1000
        );
        this._log(
          "warn",
          `No frame for ${elapsedSec}s — restarting advertisement watcher...`
        );
      } else if (reason === "visibility") {
        this._log("info", "Restarting BLE advertisement watcher after returning to foreground...");
      } else {
        this._log("info", "Restarting BLE advertisement watcher...");
      }

      this._setState(BleState.RECONNECTING, "Restarting advertisement watcher...");
      this._teardownWatchers();

      if (this._restartSettleMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this._restartSettleMs));
      }

      // Abort restart if user turned watching OFF during the settle delay.
      if (!this._isWatching) {
        return false;
      }

      const devices = await this._collectAuthorizedDevices({ quiet: true });
      if (!this._isWatching) {
        return false;
      }

      if (devices.length === 0) {
        this._consecutiveRestartFailures += 1;
        this._log("warn", "No authorized BLE devices available during restart.");
        return false;
      }

      const watchedCount = await this._attachWatchers(devices, { quiet: true });
      if (!this._isWatching) {
        return false;
      }

      if (watchedCount === 0) {
        this._consecutiveRestartFailures += 1;
        this._log(
          "warn",
          "Advertisement watcher restart failed (Bluetooth may be off); retrying with backoff."
        );
        this._setState(BleState.RECONNECTING, "Waiting to reconnect BLE watcher...");
        return false;
      }

      this._consecutiveRestartFailures = 0;
      if (reason === "watchdog") {
        this._consecutiveRestartsWithoutFrame += 1;
      } else {
        this._consecutiveRestartsWithoutFrame = 0;
      }
      this._watchStartedAt = Date.now();
      this._log(
        "info",
        `Advertisement watcher restarted on ${watchedCount} device(s).`
      );
      this._setState(BleState.WATCHING, "Listening for 0x5046 packets");
      this._startWatchdog();
      return true;
    } finally {
      this._isRestarting = false;
    }
  }

  /**
   * Stops all active advertisement watchers via `AbortController.abort()`,
   * detaches event listeners, and clears the inactivity watchdog interval.
   *
   * @param {Object} [options]
   * @param {boolean} [options.silent=false] - Suppress idle state/log emission (used during restarts).
   */
  stopWatching({ silent = false } = {}) {
    this._stopWatchdog();
    this._teardownWatchers();

    const wasWatching = this._isWatching;
    this._isWatching = false;
    this._isRestarting = false;
    this._watchStartedAt = null;
    this._consecutiveRestartsWithoutFrame = 0;
    this._consecutiveRestartFailures = 0;

    if (!silent) {
      if (wasWatching) {
        this._log("info", "Stopped watching BLE advertisements.");
      }
      if (this._support.supported) {
        this._setState(BleState.IDLE);
      }
    }
  }

  /**
   * Starts the periodic inactivity watchdog interval (default every 2s).
   *
   * @private
   */
  _startWatchdog() {
    this._stopWatchdog();
    this._watchdogTimerId = setInterval(() => {
      void this._checkWatchdog();
    }, this._watchdogCheckIntervalMs);
  }

  /**
   * Clears the periodic inactivity watchdog interval if running.
   *
   * @private
   */
  _stopWatchdog() {
    if (this._watchdogTimerId !== null) {
      clearInterval(this._watchdogTimerId);
      this._watchdogTimerId = null;
    }
  }

  /**
   * Evaluates elapsed time since the latest received 0x5046 frame (or watch
   * start) and triggers a guarded watcher restart if stalled beyond threshold.
   *
   * @returns {Promise<void>}
   * @private
   */
  async _checkWatchdog() {
    if (!this._isWatching || this._isRestarting) {
      return;
    }

    const now = Date.now();
    const lastActivity = Math.max(
      this._lastFrameAt ?? 0,
      this._watchStartedAt ?? 0,
      this._lastRestartAt ?? 0
    );
    if (lastActivity === 0) {
      return;
    }

    const backoffSteps =
      this._consecutiveRestartFailures > 0
        ? this._consecutiveRestartFailures
        : this._consecutiveRestartsWithoutFrame;

    // Exact 6s timeout on first stall; exponential backoff if repeated restarts
    // fail or keep seeing zero frames (e.g., manifold powered off or BT disabled).
    const effectiveThresholdMs = Math.min(
      this._watchdogMaxBackoffMs,
      this._watchdogStaleMs * 2 ** Math.min(backoffSteps, 3)
    );

    if (now - lastActivity >= effectiveThresholdMs) {
      await this.restartWatching({ reason: "watchdog" });
    }
  }

  /**
   * Checks `navigator.bluetooth.getAvailability()` if supported by the browser.
   * Defaults to `true` when the API is unavailable so watching is never blocked.
   *
   * @returns {Promise<boolean>}
   * @private
   */
  async _isBluetoothAdapterAvailable() {
    if (typeof navigator === "undefined" || typeof navigator.bluetooth?.getAvailability !== "function") {
      return true;
    }
    try {
      const available = await navigator.bluetooth.getAvailability();
      return available !== false;
    } catch {
      return true;
    }
  }

  /**
   * Aborts the active `AbortController` and removes all `advertisementreceived`
   * listeners without altering `_isWatching` or clearing the watchdog timer.
   *
   * @private
   */
  _teardownWatchers() {
    if (this._watchAbortController) {
      this._watchAbortController.abort();
      this._watchAbortController = null;
    }

    for (const { device, listener } of this._activeWatchers.values()) {
      device.removeEventListener("advertisementreceived", listener);
    }
    this._activeWatchers.clear();
  }

  /**
   * Attaches `advertisementreceived` listeners and calls
   * `device.watchAdvertisements({ signal })` for each authorized device.
   *
   * @param {BluetoothDevice[]} devices
   * @param {Object} [options]
   * @param {boolean} [options.quiet=false] - Reduce routine per-device info logs during watchdog restarts.
   * @returns {Promise<number>} Count of devices actively watched.
   * @private
   */
  async _attachWatchers(devices, { quiet = false } = {}) {
    this._watchAbortController = new AbortController();
    const { signal } = this._watchAbortController;

    let watchedCount = 0;

    for (const device of devices) {
      if (!this._isWatching || signal.aborted) {
        break;
      }

      if (typeof device.watchAdvertisements !== "function") {
        this._log(
          "error",
          `watchAdvertisements() is unavailable on "${device.name || device.id}". Enable chrome://flags/#enable-web-bluetooth-new-permissions-backend.`
        );
        continue;
      }

      const listener = (event) => this._handleAdvertisement(event);
      device.addEventListener("advertisementreceived", listener);
      this._activeWatchers.set(device.id, { device, listener });

      try {
        await device.watchAdvertisements({ signal });
        watchedCount += 1;
        if (!quiet) {
          this._log(
            "info",
            `Watching BLE advertisements from "${device.name || "Unnamed Device"}" (${device.id}).`
          );
        }
      } catch (error) {
        device.removeEventListener("advertisementreceived", listener);
        this._activeWatchers.delete(device.id);

        if (error && error.name === "AbortError") {
          continue;
        }

        const message = error instanceof Error ? error.message : String(error);
        this._log(
          "error",
          `watchAdvertisements() failed for "${device.name || device.id}": ${message}`
        );
      }
    }

    return watchedCount;
  }

  /**
   * Gathers previously permitted devices from `navigator.bluetooth.getDevices()`
   * and merges them with devices paired in the current session.
   *
   * @param {Object} [options]
   * @param {boolean} [options.quiet=false]
   * @returns {Promise<BluetoothDevice[]>}
   * @private
   */
  async _collectAuthorizedDevices({ quiet = false } = {}) {
    if (typeof navigator.bluetooth.getDevices === "function") {
      try {
        const persisted = await navigator.bluetooth.getDevices();
        for (const device of persisted) {
          this._knownDevices.set(device.id, device);
        }
        if (!quiet) {
          this._log("info", `getDevices() returned ${persisted.length} authorized device(s).`);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this._log("warn", `getDevices() unavailable or rejected: ${message}`);
      }
    } else if (!quiet) {
      this._log(
        "warn",
        "navigator.bluetooth.getDevices() is not available; using session-paired devices only."
      );
    }

    return Array.from(this._knownDevices.values());
  }

  /**
   * Processes incoming `advertisementreceived` events, extracts Fieldpiece
   * manufacturer data (`0x5046`), parses telemetry, updates `lastFrameAt`, and
   * notifies listeners.
   *
   * @param {BluetoothAdvertisingEvent} event
   * @private
   */
  _handleAdvertisement(event) {
    const manufacturerData = event.manufacturerData;
    if (!manufacturerData || typeof manufacturerData.get !== "function") {
      return;
    }

    const dataView = manufacturerData.get(FIELDPIECE_COMPANY_ID);
    if (!dataView) {
      return;
    }

    const rssi = typeof event.rssi === "number" ? event.rssi : null;
    const deviceName = event.device?.name || "Fieldpiece SM480V";
    const deviceId = event.device?.id || "unknown";

    try {
      const parsed = parseSm480vManufacturerData(dataView);
      const reading = {
        ...parsed,
        rssi,
        deviceName,
        deviceId,
      };

      // Reset watchdog inactivity and backoff counters on every valid frame.
      this._lastFrameAt = Date.now();
      this._consecutiveRestartsWithoutFrame = 0;
      this._consecutiveRestartFailures = 0;

      if (this._state !== BleState.RECEIVING) {
        this._setState(BleState.RECEIVING, `Receiving live telemetry from ${deviceName}`);
      }

      const fmtTemp = (v) => (typeof v === "number" ? `${v.toFixed(1)} °F` : "--");
      const vacPart = parsed.microns !== null ? ` | VAC ${parsed.microns} μm` : "";
      const refPart = parsed.refrigerant ? ` | ${parsed.refrigerant}` : "";

      this._onReading(reading);
      this._log(
        "data",
        `RX ${deviceName} (${rssi !== null ? `${rssi} dBm` : "RSSI n/a"}) | LOW ${parsed.lowPsig.toFixed(1)} psig | HIGH ${parsed.highPsig.toFixed(1)} psig | SLT ${fmtTemp(parsed.sltF)} | LLT ${fmtTemp(parsed.lltF)} | ODDB ${fmtTemp(parsed.oddbF)}${vacPart}${refPart}`,
        parsed.rawHex
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      let rawHex = "";
      try {
        rawHex = dataViewToHex(dataView);
      } catch {
        rawHex = "";
      }
      this._log("warn", `Ignored malformed 0x5046 frame (${message})`, rawHex);
    }
  }

  /**
   * Updates internal state and invokes the state-change callback.
   *
   * @param {string} nextState
   * @param {string} [detail]
   * @private
   */
  _setState(nextState, detail = "") {
    this._state = nextState;
    this._onStateChange(nextState, detail);
  }

  /**
   * Emits a timestamped log entry.
   *
   * @param {"info" | "warn" | "error" | "data"} level
   * @param {string} message
   * @param {string} [rawHex]
   * @private
   */
  _log(level, message, rawHex) {
    this._onLog({
      level,
      message,
      timestamp: new Date().toISOString(),
      rawHex,
    });
  }
}
