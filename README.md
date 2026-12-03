<!-- markdownlint-disable-file MD033 MD045 -->
<div align="center">

# 2FAHub

**Self-Hosted Dual-Mode 2FA Vault, Zero-Dependency Core Engine & Scoped Agent Machine API**

[![License](https://img.shields.io/badge/License-AGPL_v3-blue.svg?style=flat-square)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-22.5+-339933.svg?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Vue.js](https://img.shields.io/badge/Frontend-Vue_3.5-4FC08D.svg?style=flat-square&logo=vuedotjs&logoColor=white)](https://vuejs.org/)
[![TailwindCSS](https://img.shields.io/badge/CSS-Tailwind_v4-38B2AC.svg?style=flat-square&logo=tailwindcss&logoColor=white)](https://tailwindcss.com/)
[![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED.svg?style=flat-square&logo=docker&logoColor=white)](https://github.com/dengyie/2fa-hub/pkgs/container/2fa-hub)
[![Tests](https://img.shields.io/badge/tests-48%20passed-brightgreen.svg?style=flat-square)]()

[English](./README.md) · [简体中文](./README.zh-CN.md) · [Core Features](#core-features) · [Architecture](#system-architecture) · [Quick Start](#quick-start-docker) · [Agent API](#agent-machine-api) · [Design Decisions](#design-decisions)

<br>

<p align="center">
  <b>Terminates the forced dilemma between proprietary vendor cloud lock-in and single-device data traps for two-factor authentication.</b><br>
  Combines AES-256-GCM encrypted cloud synchronization for registered accounts with network-isolated local storage for guests in a unified self-hosted web vault.<br>
  Engineered with zero runtime npm dependencies on the backend, native node:sqlite storage, official RFC 4226/6238 OTP compliance, and scoped Agent Machine APIs.
</p>

</div>

---

## Motivation & Architecture Comparison

Most open-source two-factor authenticators force an operational compromise: either credentials reside on third-party commercial clouds, or they remain isolated inside a single mobile device without programmatic access:

| Evaluation Dimension | 2FAHub Vault | Traditional Authenticator Apps | Hosted Commercial SaaS |
| :--- | :--- | :--- | :--- |
| **Operation Mode** | Dual-mode: Cloud sync or 100% offline local guest | Single device local only | Mandatory vendor cloud account |
| **Backend Runtime** | Zero npm dependencies (`node:sqlite` + `node:crypto`) | N/A (Client app only) | Proprietary closed-source microservices |
| **Automation Access** | Scoped Agent Machine API (HMAC keys, one-time code retrieval) | Manual screen reading only | Restricted enterprise plans ($$$) |
| **At-Rest Encryption** | Mandatory AES-256-GCM + HKDF subkey derivation | Device keychain dependent | Server-side key management (vendor holds keys) |
| **RFC Compliance** | Verified against official RFC 4226 & RFC 6238 vectors | Variable by client implementation | Proprietary algorithms |
| **Supply Chain Risk** | Zero external runtime packages on server | Mobile app dependencies | Closed-source supply chain |

---

## Core Features

| Module | Feature Highlight | Technical Implementation & Advantage |
| :--- | :--- | :--- |
| **Dual Storage Engines** | Cloud and local modes in one app | Cloud mode stores AES-256-GCM encrypted entries in server-side SQLite; Local guest mode isolates secrets in browser `localStorage`. |
| **RFC Vector Verified** | Strict OTP protocol compliance | Supports TOTP / HOTP with SHA1, SHA256, and SHA512, 6–10 digits, and custom periods, verified against official RFC test suites. |
| **Agent Machine API** | Secure programmatic code extraction | Scoped API keys with granular permissions (`code`, `read`, `manage`); saved secret seeds are never exposed by API v1. |
| **Zero Runtime Deps** | Minimal attack surface | Node.js backend uses only built-in native modules (`node:sqlite`, `node:crypto`, `node:http`), eliminating supply-chain exposure. |
| **Recycle Bin & Trash** | 14-day deletion grace period | Soft-deleted entries enter a 14-day recovery bin with automated server-side purge sweeps upon expiration. |
| **Universal Import/Export** | Zero ecosystem lock-in | Direct import from 2FAS, Aegis (plaintext), Google Authenticator `otpauth://` links, and 2FAHub JSON; exports JSON or URI lists. |
| **Administrative Control** | Role-based tenant management | First registered account claims administrative authority: manage users, reset sessions, inspect audit logs, and toggle registration modes. |
| **Responsive Modern UI** | Mobile-first Web application | Vue 3 + Tailwind CSS v4 built on the awesome-ui component framework with dark, light, and system theme auto-switching. |

---

## System Architecture

```text
┌────────────────────────────────────────────────────────────────────────┐
│                        Clients & API Consumers                         │
│  ├─ Web Browser (Vue 3 SPA)        ├─ Mobile Browser (Camera Scan)     │
│  └─ Autonomous AI Agents           └─ External Automation Runners      │
└───────────────────────────────────┬────────────────────────────────────┘
                                    │
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│                        2FAHub Gateway & API Layer                      │
│  ├─ Pure JSON API Router           ├─ Strict CORS Origin Whitelist     │
│  ├─ Cookie / Bearer Token Auth     ├─ Anti-Brute-Force Rate Limiter    │
│  └─ Scoped API Key Validator       └─ HTTP Security Headers / CSP      │
└───────────────────┬────────────────────────────────┬───────────────────┘
                    │                                │
                    ▼                                ▼
┌───────────────────────────────────────┐ ┌──────────────────────────────┐
│        Server Engine (Zero NPM)       │ │     Client-Side Vault        │
│  ├─ node:crypto (AES-256-GCM / HKDF)  │ │  ├─ WebCrypto (PBKDF2 200k)  │
│  ├─ node:sqlite (WAL Mode Database)   │ │  ├─ LocalStorage Isolation   │
│  └─ Background Retention Janitor      │ │  └─ Camera Barcode Scanner   │
└───────────────────────────────────────┘ └──────────────────────────────┘
```

---

## Quick Start (Docker)

### 1. Launch with Docker Compose

```bash
# Clone repository
git clone https://github.com/dengyie/2fa-hub.git
cd 2fa-hub

# Start service
docker compose up -d

# Open console in browser (first registered user claims admin rights)
# http://127.0.0.1:8000
```

### 2. Standalone Container Execution

Pre-built multi-architecture images (amd64 / arm64) are published to GitHub Container Registry:

```bash
docker run -d \
  --name 2fa-hub \
  -p 127.0.0.1:8000:8000 \
  -v 2fa-hub-data:/data \
  ghcr.io/dengyie/2fa-hub:latest
```

### 3. Reverse Proxy Setup (Caddy Example)

```caddy
2fa.example.com {
    encode zstd gzip
    reverse_proxy 127.0.0.1:8000
}
```

### 4. Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `8000` | Listen port |
| `HOST` | `127.0.0.1` | Bind address; set `HOST=0.0.0.0` explicitly for external exposure |
| `DATA_DIR` | `./data` | Data directory (SQLite DB + `.master_key`) |
| `MASTER_KEY` | auto-generated | 64-char hex root key; **losing it makes stored secrets undecryptable — back it up** |
| `TOKEN_TTL_DAYS` | `14` | Session lifetime (days) |
| `REGISTER_MODE` | `open` | `open` / `closed` (admin-created accounts only) / `invite` |
| `INVITE_CODE` | empty | Invite code for `invite` mode (unset = registration closed) |
| `CF_TURNSTILE_ENABLED` | off | Set `1`/`true` to enable Turnstile human verification |
| `CF_TURNSTILE_SITEKEY` / `CF_TURNSTILE_SECRET_KEY` | empty | Turnstile credentials (also configurable in admin panel) |
| `COOKIE_SECURE` | `1` | Set `0` to disable Secure cookies (local plain-HTTP testing only) |
| `COOKIE_SAMESITE` | `Strict` | Use `None` for split cross-site deployments (requires Secure=1) |
| `ALLOWED_ORIGINS` | empty | Allowed frontend origins for split deployments (comma-separated) |
| `TRUST_PROXY` | `0` | Set `1` behind a trusted reverse proxy (client IP from XFF; otherwise rate limiting can be bypassed with forged headers) |
| `STATIC_DIR` | `web/dist` | Frontend static assets directory |
| `ONEMAIL_SEND_URL` | empty | Forgot-password mail: One-Mail external send API (all three required) |
| `ONEMAIL_SEND_TOKEN` | empty | Address JWT of the sender (send identity) |
| `ONEMAIL_FROM` | empty | Sender address (must match the JWT); missing = fail-closed to admin reset |

---

## Agent Machine API

Autonomous agents and automation scripts can retrieve verification codes programmatically using scoped API keys without exposing master secrets.

### Scope Hierarchy

| Scope Tier | Allowed Operations | Security Boundary |
| :--- | :--- | :--- |
| **`code`** | Retrieve live TOTP / advance HOTP codes | Limited to explicitly selected entries |
| **`read`** | Query entry metadata (label, issuer, type) | Secrets are never returned |
| **`manage`** | Create, update, or soft-delete entries | Standard CRUD permissions |

### API Request Example

```bash
# Fetch live 2FA code for a specific entry ID
curl -s http://127.0.0.1:8000/api/v1/entries/4/code \
  -H "Authorization: Bearer 2fa_key_live_..." \
  -H "Accept: application/json"
```

#### Response Format
```json
{
  "code": "849201",
  "remaining": 24,
  "period": 30
}
```

> **HOTP Safety Notice**: A successful HOTP request advances the server-side counter. Do not automatically retry a timed-out HOTP request, as the counter may have already advanced. TOTP requests are stateless and safe to retry.

---

## Backup & Recovery

Persistent state is stored within the designated `DATA_DIR` (`/data` in Docker):

| File | Purpose | Criticality |
| :--- | :--- | :--- |
| **`2fa-hub.db`** | SQLite database containing users and encrypted vaults | Critical |
| **`.master_key`** | Encryption root key (generated on first boot) | Irreplaceable |

> **Critical Notice**: Both `2fa-hub.db` and `.master_key` must be backed up together. Losing `.master_key` renders all server-side secrets permanently unrecoverable.

---

## Design Decisions

| Architectural Choice | Technical Rationale |
| :--- | :--- |
| **Client-Side Code Generation** | Eliminates OTP computation load on the server; allows local guest mode to function completely offline without network round-trips. |
| **Zero NPM Runtime Dependencies** | An authentication service must maintain the smallest possible attack surface; native Node.js eliminates third-party supply-chain threats. |
| **Enforced At-Rest Encryption** | Avoids the security vulnerabilities of optional encryption modes where accidental misconfiguration leaks plaintext seeds. |
| **Strict Decoupled Architecture** | Backend operates as a pure JSON API; frontend SPA can be hosted on edge CDNs (Cloudflare Pages, Vercel) while the API remains isolated. |

---

## Local Development

```bash
# 1. Start backend server (Node >= 22.5, zero npm install needed)
cd server
npm start            # Runs at http://127.0.0.1:8000

# 2. Start frontend dev server with hot reload
cd ../web
npm install
npm run dev          # Proxies /api requests to :8000

# 3. Run backend unit tests and RFC vector verification
cd ../server
node --test test/*.js
```

---

## Project Structure

```text
2fa-hub/
├── shared/          # Shared OTP mathematics (RFC 4226 / 6238 vectors, base32, URI parser)
├── server/          # Node.js ESM backend, zero runtime npm dependencies
│   ├── src/         # Core modules: crypto (AES-GCM / HKDF / scrypt), db, http router, rate limiter
│   │   └── routes/  # Auth, entries, admin management, API keys, and Agent API v1
│   └── test/        # Official RFC test suites and API integration assertions
├── web/             # Vue 3 + Vite + Tailwind CSS v4 single-page application
│   └── src/
│       ├── views/       # Cloud vault, guest vault, authentication, and admin console
│       ├── components/  # OtpCard, EntryModal, QR scanner (jsQR), and import workflows
│       └── lib/         # WebCrypto local vault, import/export parsers, and state stores
├── docs/            # Detailed API specifications and integration guides
└── Dockerfile       # Multi-stage production container build
```

---

## Contributing & License

Contributions are welcome. Please ensure that all test suites pass before submitting pull requests:

```bash
node --test server/test/*.js
```

Licensed under the [GNU Affero General Public License v3.0 (AGPL-3.0)](LICENSE).
