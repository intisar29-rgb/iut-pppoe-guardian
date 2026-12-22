# IUT PPPoE Guardian

Zero-overage monitoring, estimation, and automated PPPoE router credential switcher for IUT campus dorm Wi-Fi (`http://10.220.20.12/` + `http://192.168.0.1/`).

## Key Highlights

- **Exact Campus Protocol Support (Verified Against Live Hardware)**:
  - **IUSERS Portal (`http://10.220.20.12/`)**: Authenticates with CSRF + session cookies, parses `/dashboard` settled usage, 25th-of-month billing cycle dates, overage charges, AND fuses open in-flight 3h50m PPPoE/campus Wi-Fi sessions from `/total-usage` so active sessions never silently cross 200 hours before closing.
  - **Tenda Router (`http://192.168.0.1/`)**: Implements challenge-response `MD5(Base64(password) + random)` authentication, reads live `wanConnectTime`, `wanConnectStatus`, connected client count, and active `wanPPPoEUser`, switches credentials via `/goform/setWAN` without rebooting the router, verifies PPPoE `0306` connection establishment, and **always executes `/goform/loginOut`** in `finally` blocks so the Tenda 4-admin session limit is never exhausted.
- **Pre-Loaded Student Roster (Encrypted at Rest)**:
  - Pre-seeded with `mahdizaman`, `tahmid33`, and `intisar29` using local AES-256-GCM encryption (`data/.vault.key`).
- **Proactive Auto-Switching & Multi-Account Failover**:
  - Configurable monthly limit (default `200h`) and safety buffer (default `5h` -> auto-switches at `195.0h`).
  - Adaptive polling (tightens to 60s when within 2h of switch threshold).
  - Verifies PPPoE dial-up and post-switch portal balance; automatically fails over to the next eligible student account if authentication fails or an account is unexpectedly exhausted.
- **Conflict-Free Manual Controls**:
  - Strict single-flight priority mutex (`OperationCoordinator`) ensures manual actions and background checks never overlap or collide.
  - **Switch Now**, **Sync Now**, **Pause** (30m / 1h / 2h / 4h / custom / indefinite), and **Pin/Lock Account**.
  - **External Router Change Sync**: Detects when a roommate manually changes credentials directly on `192.168.0.1`, syncs state cleanly, and applies a configurable grace hold instead of fighting the router.
- **Off-Network Resilience, Simulation Mode & Remote Access**:
  - **Graceful Offline Handling**: Detects when `192.168.0.1` or `10.220.20.12` is unreachable, pauses polling without log spam, continues live remaining-hour estimates from the last sync, and automatically resyncs upon reconnection.
  - **Interactive Simulation Sandbox**: 1-click switch between `Live Network` and `Simulation` to test fast-forwarding, threshold triggers, failover, external conflicts, 25th quota resets, and disconnects while off-network.
  - **Off-Campus Remote Control & Mobile Alerts**:
    1. **1-Click Public HTTPS Tunnel** (`cloudflared` outbound tunnel manager with QR code pairing & Access Key protection).
    2. **Telegram Bot Remote Control & Alerts** (works behind campus NAT with zero port-forwarding: `/status`, `/sync`, `/switch <user>`, `/pause [mins]`, `/resume`, `/pin <user>`, `/unpin`).
    3. **ntfy.sh Zero-Signup Phone Push Notifications** & **Discord/Generic Webhooks**.

---

## Quick Start

Requires **Node.js v22.5+ / v24+** (uses built-in `node:sqlite` — zero C++ build tools required, runs on Windows, Linux, macOS, Raspberry Pi, and Android Termux).

```bash
# Install dependencies
npm install

# Build frontend & server bundle
npm run build

# Start always-on daemon (serves dashboard + API on port 3456)
npm start
```

Open **http://localhost:3456** in your browser.

### Development & Testing

```bash
# Run automated test suite
npm test

# Run server in watch mode (terminal 1) + Vite HMR UI (terminal 2)
npm run dev:server
npm run dev:client
```
