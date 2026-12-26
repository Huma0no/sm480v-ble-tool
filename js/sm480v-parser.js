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
 * - Bytes 6-7:   lowPsig       (Int16 LE / 10)  - Suction / Low-side pressure (psig)
 * - Bytes 8-9:   highPsig      (Int16 LE / 10)  - Liquid / High-side pressure (psig)
 * - Bytes 10-11: sltF          (Int16 LE / 10)  - Suction line temperature (°F, null if 0x8AD0)
 * - Bytes 12-13: lltF          (Int16 LE / 10)  - Liquid line temperature (°F, null if 0x8AD0)
 * - Bytes 15-16: microns       (Uint16 LE)      - Vacuum reading in μm (valid only when byte[17] === 0x00)
 * - Byte 17:     vacuumFlag    (Uint8)          - 0x00 when in vacuum mode; non-zero otherwise
 * - Bytes 20-21: oddbF         (Int16 LE / 10)  - Outdoor dry bulb temperature (°F, null if 0x8AD0)
 * - Byte 25:     refrigerantId (Uint8)          - Refrigerant lookup index (see REFRIGERANT_MAP)
 */

/**
 * Fieldpiece Instruments Bluetooth SIG Company Identifier (ASCII "FP" little-endian).
 * @type {number}
 */
export const FIELDPIECE_COMPANY_ID = 0x5046;

/**
 * Minimum byte length required to decode core SM480V pressure/temperature fields
 * (offsets 6 through 13 inclusive). Extended fields (microns, vacuumFlag, oddbF,
 * refrigerantId) are decoded when the full 27-byte payload is present.
 * @type {number}
 */
export const MIN_SM480V_PAYLOAD_LENGTH = 14;

/**
 * Raw unsigned 16-bit little-endian sentinel (`D0 8A` on the wire, `-30000` in
 * Int16 LE / `-3000.0` after scaling) broadcast by the SM480V when a temperature
 * probe (SLT, LLT, or ODDB) is disconnected.
 * @type {number}
 */
export const DISCONNECTED_TEMP_SENTINEL = 0x8ad0;

/**
 * Verified mapping of SM480V byte 25 (`refrigerantId`) to refrigerant names.
 * @readonly
 */
export const REFRIGERANT_MAP = Object.freeze({
  0x00: "R-22",
  0x01: "R-410A",
  0x2c: "R-32",
  0x4d: "R-454B",
});

/**
 * Byte offsets within the SM480V manufacturerData payload (excluding the 2-byte
 * company identifier, which Web Bluetooth strips and exposes as the map key).
 * @readonly
 */
const FIELD_OFFSETS = Object.freeze({
  LOW_PSIG: 6,
  HIGH_PSIG: 8,
  SLT_F: 10,
  LLT_F: 12,
  MICRONS: 15,
  VACUUM_FLAG: 17,
  ODDB_F: 20,
  REFRIGERANT_ID: 25,
});

/**
 * Scale factor applied to signed 16-bit pressure and temperature values.
 * @type {number}
 */
const TELEMETRY_SCALE = 10;

/**
 * @typedef {Object} Sm480vReading
 * @property {number} lowPsig - Suction / low-side pressure in psig.
 * @property {number} highPsig - Liquid / high-side pressure in psig.
 * @property {number | null} sltF - Suction line temperature in °F, or null if disconnected.
 * @property {number | null} lltF - Liquid line temperature in °F, or null if disconnected.
 * @property {number | null} oddbF - Outdoor dry bulb temperature in °F, or null if disconnected/unavailable.
 * @property {number | null} vacuumFlag - Raw vacuum mode flag byte (0x00 = vacuum mode), or null if unavailable.
 * @property {number | null} microns - Vacuum reading in microns (μm) when vacuumFlag === 0x00, otherwise null.
 * @property {number | null} refrigerantId - Raw refrigerant ID byte, or null if unavailable.
 * @property {string | null} refrigerant - Refrigerant label (e.g., "R-32", "Unknown (0xXX)"), or null if unavailable.
 * @property {string[]} bytes - Array of uppercase two-character hex byte pairs.
 * @property {string} rawHex - Uppercase space-separated hexadecimal payload string.
 * @property {string} timestamp - ISO-8601 UTC timestamp recorded when parsed.
 */

/**
 * Converts a DataView into an array of uppercase two-character hex byte strings.
 *
 * @param {DataView} dataView - Binary view of the BLE manufacturer payload.
 * @returns {string[]} Array of uppercase hex byte strings (e.g., ["01", "A4", "FF"]).
 */
export function dataViewToHexBytes(dataView) {
  if (!(dataView instanceof DataView)) {
    throw new TypeError("Expected a DataView instance for hex conversion.");
  }

  const hexBytes = new Array(dataView.byteLength);
  for (let i = 0; i < dataView.byteLength; i += 1) {
    hexBytes[i] = dataView.getUint8(i).toString(16).padStart(2, "0").toUpperCase();
  }
  return hexBytes;
}

/**
 * Converts a DataView into an uppercase space-separated hexadecimal string.
 *
 * @param {DataView} dataView - Binary view of the BLE manufacturer payload.
 * @returns {string} Space-separated uppercase hex bytes (e.g., "01 A4 FF 00").
 */
export function dataViewToHex(dataView) {
  return dataViewToHexBytes(dataView).join(" ");
}

/**
 * Decodes a signed 16-bit little-endian temperature (°F * 10), returning `null`
 * if the raw `Uint16 LE` value matches {@link DISCONNECTED_TEMP_SENTINEL} (`0x8AD0`).
 *
 * @param {DataView} dataView
 * @param {number} offset
 * @returns {number | null}
 */
function decodeTemperatureF(dataView, offset) {
  if (dataView.getUint16(offset, true) === DISCONNECTED_TEMP_SENTINEL) {
    return null;
  }
  return dataView.getInt16(offset, true) / TELEMETRY_SCALE;
}

/**
 * Resolves a refrigerant ID byte via {@link REFRIGERANT_MAP}, falling back to
 * `"Unknown (0xXX)"` for unmapped IDs.
 *
 * @param {number} refrigerantId
 * @returns {string}
 */
export function formatRefrigerantName(refrigerantId) {
  if (Object.prototype.hasOwnProperty.call(REFRIGERANT_MAP, refrigerantId)) {
    return REFRIGERANT_MAP[refrigerantId];
  }
  const hex = refrigerantId.toString(16).padStart(2, "0").toUpperCase();
  return `Unknown (0x${hex})`;
}

/**
 * Parses a Fieldpiece SM480V BLE manufacturerData payload into structured
 * HVAC manifold telemetry readings.
 *
 * @param {DataView} dataView - DataView returned by `event.manufacturerData.get(0x5046)`.
 * @returns {Sm480vReading} Decoded pressures, temperatures, vacuum microns, refrigerant, raw bytes/hex, and ISO timestamp.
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
  const sltF = decodeTemperatureF(dataView, FIELD_OFFSETS.SLT_F);
  const lltF = decodeTemperatureF(dataView, FIELD_OFFSETS.LLT_F);

  const vacuumFlag =
    dataView.byteLength > FIELD_OFFSETS.VACUUM_FLAG
      ? dataView.getUint8(FIELD_OFFSETS.VACUUM_FLAG)
      : null;

  const microns =
    vacuumFlag === 0x00 && dataView.byteLength >= FIELD_OFFSETS.MICRONS + 2
      ? dataView.getUint16(FIELD_OFFSETS.MICRONS, true)
      : null;

  const oddbF =
    dataView.byteLength >= FIELD_OFFSETS.ODDB_F + 2
      ? decodeTemperatureF(dataView, FIELD_OFFSETS.ODDB_F)
      : null;

  const refrigerantId =
    dataView.byteLength > FIELD_OFFSETS.REFRIGERANT_ID
      ? dataView.getUint8(FIELD_OFFSETS.REFRIGERANT_ID)
      : null;

  const refrigerant =
    refrigerantId !== null ? formatRefrigerantName(refrigerantId) : null;

  const bytes = dataViewToHexBytes(dataView);

  return {
    lowPsig,
    highPsig,
    sltF,
    lltF,
    oddbF,
    vacuumFlag,
    microns,
    refrigerantId,
    refrigerant,
    bytes,
    rawHex: bytes.join(" "),
    timestamp: new Date().toISOString(),
  };
}
