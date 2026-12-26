# sm480v-ble-tool

Standalone, zero-build, static PWA prototype for reading live **Fieldpiece SM480V** digital manifold telemetry via the **Web Bluetooth API** (`manufacturerData` advertisements — no GATT connection required).

## Features

- **Zero-build static ES modules**: Pure HTML, CSS, and vanilla JavaScript — deployable directly on GitHub Pages or any static HTTPS host.
- **Connectionless passive telemetry**: Reads live pressures, line/ambient temperatures, vacuum microns, and active refrigerant from BLE advertising packets via `device.watchAdvertisements()` without occupying the manifold's GATT connection slot.
- **Chrome Android reliability**: Built-in 6-second inactivity watchdog, Screen Wake Lock API integration, and foreground `visibilitychange` recovery.
- **Reusable parser module**: `js/sm480v-parser.js` is a pure, dependency-free ES module ready to drop directly into FieldOps.
- **Outdoor industrial UI**: High-contrast, mobile-first dark interface with tabular readouts for `LOW (psig)`, `HIGH (psig)`, `SLT (°F)`, `LLT (°F)`, `ODDB (°F)`, `VACUUM (μm)`, Refrigerant badge, RSSI signal meter, live status pill, and a collapsible `Debug Log` with live byte-diff grid and labeled JSON snapshot copy.

## Repository Structure

```text
sm480v-ble-tool/
├── index.html          # Standalone mobile-first PWA entry point
├── styles.css          # High-contrast dark industrial stylesheet
├── manifest.json       # Standalone PWA web app manifest
├── js/
│   ├── sm480v-parser.js # Pure ES module decoding 0x5046 manufacturerData frames
│   ├── ble-manager.js   # Web Bluetooth pairing, getDevices(), watchAdvertisements(), watchdog
│   └── app.js           # UI state, Wake Lock, byte-diff grid, and snapshot controller
└── README.md
```

## Verified SM480V BLE Advertisement Format

The Fieldpiece SM480V broadcasts live manifold readings inside BLE **Manufacturer Specific Data** (AD Type `0xFF`):

- **Company Identifier**: `0x5046` (ASCII `"FP"` in little-endian wire order: `46 50`)
- **Payload Length**: 27 bytes (after the 2-byte Company Identifier, which Web Bluetooth strips and exposes as the `Map` key in `event.manufacturerData.get(0x5046)`)
- **Disconnected Temperature Probe Sentinel**: `0x8AD0` (`D0 8A` little-endian, which decodes to `-30000` / `-3000.0` in `Int16 LE / 10`). When `sltF`, `lltF`, or `oddbF` matches raw `Uint16 LE === 0x8AD0`, the parser returns `null` and the UI displays `"--"`.

| Byte Offset | Type | Scale / Rule | Field | Description | Unit |
| --- | --- | --- | --- | --- | --- |
| `6–7` | `Int16 LE` | `/ 10` | `lowPsig` | Suction / Low-side pressure | `psig` |
| `8–9` | `Int16 LE` | `/ 10` | `highPsig` | Liquid / High-side pressure | `psig` |
| `10–11` | `Int16 LE` | `/ 10` (`null` if `0x8AD0`) | `sltF` | Suction line temperature | `°F` |
| `12–13` | `Int16 LE` | `/ 10` (`null` if `0x8AD0`) | `lltF` | Liquid line temperature | `°F` |
| `15–16` | `Uint16 LE` | Direct (`null` if `byte[17] !== 0x00`) | `microns` | Vacuum reading (valid only in vacuum mode) | `μm` |
| `17` | `Uint8` | `0x00` = vacuum mode | `vacuumFlag` | Vacuum mode indicator (`0x00` active, e.g. `0x0C` inactive) | flag |
| `20–21` | `Int16 LE` | `/ 10` (`null` if `0x8AD0`) | `oddbF` | Outdoor dry bulb temperature | `°F` |
| `25` | `Uint8` | Lookup via `REFRIGERANT_MAP` | `refrigerantId` / `refrigerant` | Active refrigerant ID and display name | enum |

### Verified Refrigerant IDs (Byte `25`)

| Raw Hex (`byte[25]`) | Refrigerant Name |
| --- | --- |
| `0x00` | `R-22` |
| `0x01` | `R-410A` |
| `0x2C` | `R-32` |
| `0x4D` | `R-454B` |
| Other `0xXX` | `Unknown (0xXX)` |

### Parser API (`js/sm480v-parser.js`)

```js
import {
  FIELDPIECE_COMPANY_ID,
  DISCONNECTED_TEMP_SENTINEL,
  REFRIGERANT_MAP,
  parseSm480vManufacturerData,
} from "./js/sm480v-parser.js";

const dataView = event.manufacturerData.get(FIELDPIECE_COMPANY_ID); // 0x5046
const reading = parseSm480vManufacturerData(dataView);
// {
//   lowPsig: 118.5,
//   highPsig: 342.0,
//   sltF: 54.2,          // or null when raw Uint16 === 0x8AD0
//   lltF: 96.8,          // or null when raw Uint16 === 0x8AD0
//   oddbF: 82.4,         // or null when raw Uint16 === 0x8AD0
//   vacuumFlag: 0x0c,    // 0x00 when in vacuum mode
//   microns: null,       // Uint16 LE (e.g., 547) when vacuumFlag === 0x00
//   refrigerantId: 0x2c,
//   refrigerant: "R-32",
//   bytes: ["04", "80", "01", ...],
//   rawHex: "04 80 01 00 10 00 ...",
//   timestamp: "2026-12-26T16:45:00.000Z"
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
4. Once authorized, **Auto-connect / Watch** begins listening passively for `0x5046` advertisements, acquires a Screen Wake Lock, and arms the 6-second inactivity watchdog to keep live readings flowing on Chrome Android.
5. Toggle **Auto-connect / Watch** off at any time to abort the active `watchAdvertisements()` `AbortController`, stop the watchdog, and release the Screen Wake Lock cleanly.
6. Expand **Debug Log** to inspect the 27-byte live diff grid, copy labeled JSON snapshots, review timestamped BLE events, or click **Simulate Frame** to cycle normal, disconnected-probe, vacuum, and refrigerant frames offline.
