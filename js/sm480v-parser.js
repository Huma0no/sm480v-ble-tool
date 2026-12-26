/**
 * @file sm480v-parser.js
 * @description Pure ES module for decoding Fieldpiece SM480V digital manifold
 * Bluetooth Low Energy (BLE) manufacturer-specific advertisement payloads.
 *
 * Designed with zero external dependencies so it can be reused directly inside
 * FieldOps or any browser/Node.js runtime supporting DataView.
 *
 * Verified payload specification (27-byte manufacturer data payload):
 * - Company Identifier: 0x5046 (ASCII "FP", little-endian on the wire: 46 50)
 * - Bytes 6-7:   lowPsig  (Int16 LE / 10) - Suction / Low-side pressure (psig)
 * - Bytes 8-9:   highPsig (Int16 LE / 10) - Liquid / High-side pressure (psig)
 * - Bytes 10-11: sltF     (Int16 LE / 10) - Suction line temperature (°F)
 * - Bytes 12-13: lltF     (Int16 LE / 10) - Liquid line temperature (°F)
 */

/**
 * Fieldpiece Instruments Bluetooth SIG Company Identifier (ASCII "FP" little-endian).
 * @type {number}
 */
export const FIELDPIECE_COMPANY_ID = 0x5046;

/**
 * Minimum byte length required to decode the core SM480V telemetry fields
 * (offsets 6 through 13 inclusive).
 * @type {number}
 */
export const MIN_SM480V_PAYLOAD_LENGTH = 14;

/**
 * Byte offsets for little-endian signed 16-bit telemetry fields within the
 * SM480V manufacturerData payload (excluding the 2-byte company identifier,
 * which Web Bluetooth strips and exposes as the map key).
 * @readonly
 */
const FIELD_OFFSETS = Object.freeze({
  LOW_PSIG: 6,
  HIGH_PSIG: 8,
  SLT_F: 10,
  LLT_F: 12,
});

/**
 * Scale factor applied to raw signed 16-bit integer telemetry values.
 * @type {number}
 */
const TELEMETRY_SCALE = 10;

/**
 * @typedef {Object} Sm480vReading
 * @property {number} lowPsig - Suction / low-side pressure in psig.
 * @property {number} highPsig - Liquid / high-side pressure in psig.
 * @property {number} sltF - Suction line temperature in degrees Fahrenheit (°F).
 * @property {number} lltF - Liquid line temperature in degrees Fahrenheit (°F).
 * @property {string} rawHex - Uppercase space-separated hexadecimal payload string.
 * @property {string} timestamp - ISO-8601 UTC timestamp recorded when parsed.
 */

/**
 * Converts a DataView into an uppercase space-separated hexadecimal string.
 *
 * @param {DataView} dataView - Binary view of the BLE manufacturer payload.
 * @returns {string} Space-separated uppercase hex bytes (e.g., "01 A4 FF 00").
 */
export function dataViewToHex(dataView) {
  if (!(dataView instanceof DataView)) {
    throw new TypeError("Expected a DataView instance for hex conversion.");
  }

  const hexBytes = new Array(dataView.byteLength);
  for (let i = 0; i < dataView.byteLength; i += 1) {
    hexBytes[i] = dataView.getUint8(i).toString(16).padStart(2, "0").toUpperCase();
  }
  return hexBytes.join(" ");
}

/**
 * Parses a Fieldpiece SM480V BLE manufacturerData payload into structured
 * HVAC manifold telemetry readings.
 *
 * @param {DataView} dataView - DataView returned by `event.manufacturerData.get(0x5046)`.
 * @returns {Sm480vReading} Decoded pressures, temperatures, raw hex string, and ISO timestamp.
 * @throws {TypeError} If `dataView` is not a valid DataView instance.
 * @throws {RangeError} If `dataView.byteLength` is shorter than 14 bytes.
 */
export function parseSm480vManufacturerData(dataView) {
  if (!(dataView instanceof DataView)) {
    throw new TypeError(
      "Invalid manufacturerData: expected a DataView instance."
    );
  }

  if (dataView.byteLength < MIN_SM480V_PAYLOAD_LENGTH) {
    throw new RangeError(
      `SM480V payload too short: expected at least ${MIN_SM480V_PAYLOAD_LENGTH} bytes, received ${dataView.byteLength} bytes.`
    );
  }

  const lowPsig = dataView.getInt16(FIELD_OFFSETS.LOW_PSIG, true) / TELEMETRY_SCALE;
  const highPsig = dataView.getInt16(FIELD_OFFSETS.HIGH_PSIG, true) / TELEMETRY_SCALE;
  const sltF = dataView.getInt16(FIELD_OFFSETS.SLT_F, true) / TELEMETRY_SCALE;
  const lltF = dataView.getInt16(FIELD_OFFSETS.LLT_F, true) / TELEMETRY_SCALE;

  return {
    lowPsig,
    highPsig,
    sltF,
    lltF,
    rawHex: dataViewToHex(dataView),
    timestamp: new Date().toISOString(),
  };
}
