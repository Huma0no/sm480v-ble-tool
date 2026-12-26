# sm480v-ble-tool

Standalone, zero-build, static PWA prototype for reading live **Fieldpiece SM480V** digital manifold telemetry via the **Web Bluetooth API** (`manufacturerData` advertisements — no GATT connection required).

## Features

- **Zero-build static ES modules**: Pure HTML, CSS, and vanilla JavaScript — deployable directly on GitHub Pages or any static HTTPS host.
- **Connectionless passive telemetry**: Reads live pressures and line temperatures from BLE advertising packets via `device.watchAdvertisements()` without occupying the manifold's GATT connection slot.
- **Reusable parser module**: `js/sm480v-parser.js` is a pure, dependency-free ES module ready to drop directly into FieldOps.
- **Outdoor industrial UI**: High-contrast, mobile-first dark interface with tabular readouts for `LOW (psig)`, `HIGH (psig)`, `SLT (°F)`, `LLT (°F)`, RSSI signal meter, live status pill, and a collapsible `Debug Log` showing live `rawHex` frames.

## Repository Structure

```text
sm480v-ble-tool/
├── index.html          # Standalone mobile-first PWA entry point
├── styles.css          # High-contrast dark industrial stylesheet
├── manifest.json       # Standalone PWA web app manifest
├── js/
│   ├── sm480v-parser.js # Pure ES module decoding 0x5046 manufacturerData frames
│   ├── ble-manager.js   # Web Bluetooth pairing, getDevices(), watchAdvertisements()
│   └── app.js           # UI state, telemetry rendering, and debug log controller
└── README.md
```

## Verified SM480V BLE Advertisement Format

The Fieldpiece SM480V broadcasts live manifold readings inside BLE **Manufacturer Specific Data** (AD Type `0xFF`):

- **Company Identifier**: `0x5046` (ASCII `"FP"` in little-endian wire order: `46 50`)
- **Payload Length**: 27 bytes (after the 2-byte Company Identifier, which Web Bluetooth strips and exposes as the `Map` key in `event.manufacturerData.get(0x5046)`)
- **Encoding**: Signed 16-bit little-endian integers (`Int16 LE`) divided by `10` (`DataView.prototype.getInt16(offset, true) / 10`)

| Byte Offset | Type | Scale | Field | Description | Unit |
| --- | --- | --- | --- | --- | --- |
| `6–7` | `Int16 LE` | `/ 10` | `lowPsig` | Suction / Low-side pressure | `psig` |
| `8–9` | `Int16 LE` | `/ 10` | `highPsig` | Liquid / High-side pressure | `psig` |
| `10–11` | `Int16 LE` | `/ 10` | `sltF` | Suction line temperature | `°F` |
| `12–13` | `Int16 LE` | `/ 10` | `lltF` | Liquid line temperature | `°F` |

### Parser API (`js/sm480v-parser.js`)

```js
import {
  FIELDPIECE_COMPANY_ID,
  parseSm480vManufacturerData,
} from "./js/sm480v-parser.js";

const dataView = event.manufacturerData.get(FIELDPIECE_COMPANY_ID); // 0x5046
const reading = parseSm480vManufacturerData(dataView);
// {
//   lowPsig: 118.5,
//   highPsig: 342.0,
//   sltF: 54.2,
//   lltF: 96.8,
//   rawHex: "04 80 01 00 10 00 A1 04 5C 0D 1E 02 C8 03 ...",
//   timestamp: "2026-12-26T01:15:00.000Z"
// }
```

## Browser & Hosting Requirements

### 1. HTTPS / Secure Context Required

Web Bluetooth is strictly restricted to **Secure Contexts**:

- **Production / Field Use**: Host over HTTPS using **GitHub Pages** or **Tailscale Funnel** (`tailscale funnel 8080`).
- **Local Development**: `http://localhost` and `http://127.0.0.1` are treated as secure contexts by Chromium browsers.

Serve locally with any static HTTP server:

```bash
python3 -m http.server 8080
```

Then open `http://localhost:8080`.

### 2. Chrome Android Permissions Flag

Passive advertisement watching (`device.watchAdvertisements()`) and persistent device recall (`navigator.bluetooth.getDevices()`) are still gated behind an experimental permissions backend in some Chrome builds (especially Chrome on Android).

If auto-reconnect or `watchAdvertisements()` is unavailable or restricted:

1. Open Chrome on Android (or desktop Chrome) and navigate to:
   ```text
   chrome://flags/#enable-web-bluetooth-new-permissions-backend
   ```
2. Set **Use the new permissions backend for Web Bluetooth** to **Enabled**.
3. Relaunch Chrome.

## Usage

1. Power on your **Fieldpiece SM480V** manifold with Bluetooth enabled.
2. Open the app over HTTPS (or `localhost`) in Chrome.
3. Tap **Pair SM480V** to perform one-time browser authorization (filtered by company ID `0x5046`).
   - If your manifold does not appear in the filtered chooser during testing, enable **Fallback: scan all BLE devices (`acceptAllDevices`)** and tap **Pair SM480V** again.
4. Once authorized, **Auto-connect / Watch** begins listening passively for `0x5046` advertisements and updates the four telemetry cards, RSSI readout, and timestamp in real time.
5. Toggle **Auto-connect / Watch** off at any time to abort the active `watchAdvertisements()` `AbortController` cleanly.
6. Expand **Debug Log** to inspect live `rawHex` payloads (bytes `6–13` highlighted), review timestamped BLE lifecycle events, or click **Simulate Frame** to test the parser and UI without hardware.
