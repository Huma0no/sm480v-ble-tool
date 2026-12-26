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
 * - Parsing `advertisementreceived` frames with `parseSm480vManufacturerData`
 * - Lifecycle state notifications and structured diagnostic logging
 */

import {
  FIELDPIECE_COMPANY_ID,
  parseSm480vManufacturerData,
  dataViewToHex,
} from "./sm480v-parser.js";

/**
 * Lifecycle states emitted by {@link Sm480vBleManager}.
 * @readonly
 * @enum {string}
 */
export const BleState = Object.freeze({
  IDLE: "idle",
  PAIRING: "pairing",
  WATCHING: "watching",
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
 * @property {number} sltF - Suction line temperature (°F).
 * @property {number} lltF - Liquid line temperature (°F).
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
 * Manages pairing and passive advertisement monitoring for Fieldpiece SM480V
 * digital manifolds using Web Bluetooth.
 */
export class Sm480vBleManager {
  /**
   * @param {Object} [callbacks]
   * @param {(state: string, detail?: string) => void} [callbacks.onStateChange] - Invoked on BLE state transitions.
   * @param {(reading: BleTelemetryEvent) => void} [callbacks.onReading] - Invoked when a valid SM480V frame is decoded.
   * @param {(entry: BleLogEntry) => void} [callbacks.onLog] - Invoked for diagnostic log entries.
   */
  constructor({ onStateChange, onReading, onLog } = {}) {
    this._onStateChange = typeof onStateChange === "function" ? onStateChange : () => {};
    this._onReading = typeof onReading === "function" ? onReading : () => {};
    this._onLog = typeof onLog === "function" ? onLog : () => {};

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
          previousState === BleState.RECEIVING || previousState === BleState.WATCHING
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
   * session. Uses an `AbortController` for clean cancellation.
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

    // Stop any previous watch cycle cleanly before starting a new one.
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

    this._watchAbortController = new AbortController();
    const { signal } = this._watchAbortController;
    this._isWatching = true;
    this._setState(BleState.WATCHING, `Watching ${devices.length} device(s)...`);

    let watchedCount = 0;

    for (const device of devices) {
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
        this._log(
          "info",
          `Watching BLE advertisements from "${device.name || "Unnamed Device"}" (${device.id}).`
        );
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

    if (watchedCount === 0) {
      this.stopWatching({ silent: true });
      const msg =
        "Unable to watch advertisements. Verify Bluetooth is enabled and check chrome://flags/#enable-web-bluetooth-new-permissions-backend.";
      this._setState(BleState.ERROR, msg);
      return false;
    }

    return true;
  }

  /**
   * Stops all active advertisement watchers via `AbortController.abort()` and
   * detaches event listeners.
   *
   * @param {Object} [options]
   * @param {boolean} [options.silent=false] - Suppress idle state/log emission (used during restarts).
   */
  stopWatching({ silent = false } = {}) {
    if (this._watchAbortController) {
      this._watchAbortController.abort();
      this._watchAbortController = null;
    }

    for (const { device, listener } of this._activeWatchers.values()) {
      device.removeEventListener("advertisementreceived", listener);
    }
    this._activeWatchers.clear();

    const wasWatching = this._isWatching;
    this._isWatching = false;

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
   * Gathers previously permitted devices from `navigator.bluetooth.getDevices()`
   * and merges them with devices paired in the current session.
   *
   * @returns {Promise<BluetoothDevice[]>}
   * @private
   */
  async _collectAuthorizedDevices() {
    if (typeof navigator.bluetooth.getDevices === "function") {
      try {
        const persisted = await navigator.bluetooth.getDevices();
        for (const device of persisted) {
          this._knownDevices.set(device.id, device);
        }
        this._log("info", `getDevices() returned ${persisted.length} authorized device(s).`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this._log("warn", `getDevices() unavailable or rejected: ${message}`);
      }
    } else {
      this._log(
        "warn",
        "navigator.bluetooth.getDevices() is not available; using session-paired devices only."
      );
    }

    return Array.from(this._knownDevices.values());
  }

  /**
   * Processes incoming `advertisementreceived` events, extracts Fieldpiece
   * manufacturer data (`0x5046`), parses telemetry, and notifies listeners.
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

      if (this._state !== BleState.RECEIVING) {
        this._setState(BleState.RECEIVING, `Receiving live telemetry from ${deviceName}`);
      }

      this._onReading(reading);
      this._log(
        "data",
        `RX ${deviceName} (${rssi !== null ? `${rssi} dBm` : "RSSI n/a"}) | LOW ${parsed.lowPsig.toFixed(1)} psig | HIGH ${parsed.highPsig.toFixed(1)} psig | SLT ${parsed.sltF.toFixed(1)} °F | LLT ${parsed.lltF.toFixed(1)} °F`,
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
