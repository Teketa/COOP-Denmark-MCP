# COOP Denmark Discounts MCP Server (`coop-mcp`)

![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)
![MCP](https://img.shields.io/badge/MCP-stdio%20%26%20Streamable%20HTTP-6E56CF)
![Docker](https://img.shields.io/badge/Docker-GHCR%20amd64%2Farm64-2496ED?logo=docker&logoColor=white)
[![Build & Publish Docker Image](https://github.com/Teketa/COOP-Denmark-MCP/actions/workflows/docker-publish.yml/badge.svg)](https://github.com/Teketa/COOP-Denmark-MCP/actions/workflows/docker-publish.yml)

An unofficial [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server for **COOP Denmark** (`SuperBrugsen`, `365 discount`, `Kvickly`, `Brugsen`, etc.) built for **Claude Desktop**, **Claude Code**, and **Claude Mobile** (via self-hosted Docker + Cloudflare Tunnel).

Ask Claude to check your weekly groceries, compare deals across your nearby COOP stores, and activate personal coupons before you go shopping.

---

## Table of Contents

- [Features](#features)
- [Architecture](#architecture)
- [Quick Start (Local: Claude Desktop & Claude Code)](#quick-start-local-claude-desktop--claude-code)
- [Interactive COOP + MitID Login](#interactive-coop--mitid-login)
- [Self-Hosting for Claude Mobile (Docker / Unraid + Cloudflare Tunnel)](#self-hosting-for-claude-mobile-docker--unraid--cloudflare-tunnel)
- [Configuration](#configuration)
- [Session Persistence & Security](#session-persistence--security)
- [Available MCP Tools](#available-mcp-tools)
- [Example Prompts](#example-prompts)
- [Troubleshooting](#troubleshooting)
- [Project Structure & Development](#project-structure--development)
- [Reverse-Engineered API Notes](#reverse-engineered-api-notes)

---

## Features

- **All three COOP discount types**:
  - **Personlige Tilbud** (`offerType == "personalOffer"`): personal coupons with price, normal price, validity dates, activation state, and `couponId`.
  - **Medlemstilbud** (`offerType == "memberOffer"`): member-only store offers.
  - **Avisen** (`v1/catalogs` + Tjek Incito extraction): weekly store flyers plus structured item/price parsing (`get_leaflet_offers`).
- **Act on personal discounts**: Activate or deactivate individual personal coupons, or batch-activate all unactivated offers for specific stores (with `dry_run` preview).
- **Store-first grouping & smart 365 merging**:
  - Prioritizes your nearby stores via `COOP_PREFERRED_CHAINS` (e.g., `SuperBrugsen,365discount`) so the stores you actually visit appear first.
  - Automatically merges COOP's legacy `"Coop 365 (Legacy)"` (`"8"`) coupons with `"365 discount"` (`"coop365"`) leaflets under one unified **365 discount** group.
- **Interactive 4-step Login TUI**: Terminal login assistant (`npm run login`) that automatically unwraps COOP's MitID mobile app-links for desktop browsers, warns about MitID pitfalls, handles errors gracefully, and prints clean copy-safe URLs.
- **Local & Remote transports**:
  - **Local `stdio`** (`dist/index.js`) for Claude Desktop and Claude Code.
  - **Remote Streamable HTTP** (`dist/http.js`) with **OAuth 2.1 + PKCE (`S256`)** (Dynamic Client Registration for Claude Mobile / `claude.ai`) and **static Bearer auth** protected by `MCP_ACCESS_TOKEN`.

---

## Architecture

```mermaid
flowchart LR
  subgraph Clients
    CM["Claude Mobile / claude.ai"]
    CD["Claude Desktop / Claude Code"]
  end

  subgraph SelfHosted["Docker / Unraid Host"]
    CF["Cloudflare Tunnel\n(HTTPS)"]
    HTTP["coop-mcp HTTP Server\n(dist/http.js · OAuth 2.1 + /mcp)"]
    STDIO["coop-mcp stdio\n(dist/index.js)"]
    DATA["/data Volume\ntokens.json · oauth-state.json"]
  end

  subgraph Upstream["Upstream APIs"]
    COOP["COOP Lobyco APIs\napi.coopdk.lobyco.net\nauth.coopdk.lobyco.net"]
    TJEK["Tjek Incito API\nsquid-api.tjek.com"]
  end

  CM -->|"HTTPS + OAuth 2.1"| CF --> HTTP
  CD -->|"MCP stdio"| STDIO
  HTTP <--> DATA
  STDIO <--> DATA
  HTTP --> COOP
  STDIO --> COOP
  HTTP --> TJEK
  STDIO --> TJEK
```

---

## Quick Start (Local: Claude Desktop & Claude Code)

Requires **Node.js >= 20**.

### 1. Clone, Install, Build & Test

```bash
git clone https://github.com/Teketa/COOP-Denmark-MCP.git
cd COOP-Denmark-MCP
npm install
npm run build
npm test
```

### 2. Log into Your COOP Account

```bash
npm run login
```

Follow the [Interactive COOP + MitID Login](#interactive-coop--mitid-login) guide below to complete COOP + MitID sign-in once. Tokens are saved locally with `0600` permissions to `~/.config/coop-mcp/tokens.json` (or `$COOP_TOKEN_FILE`).

### 3. Add to Claude Desktop or Claude Code

<details>
<summary><strong>Claude Desktop</strong> (<code>claude_desktop_config.json</code>)</summary>

```json
{
  "mcpServers": {
    "coop": {
      "command": "node",
      "args": ["/path/to/COOP-Denmark-MCP/dist/index.js"],
      "env": {
        "COOP_PREFERRED_CHAINS": "SuperBrugsen,365discount"
      }
    }
  }
}
```

</details>

<details>
<summary><strong>Claude Code</strong> (<code>.mcp.json</code>)</summary>

```json
{
  "mcpServers": {
    "coop": {
      "command": "node",
      "args": ["/path/to/COOP-Denmark-MCP/dist/index.js"],
      "env": {
        "COOP_PREFERRED_CHAINS": "SuperBrugsen,365discount"
      }
    }
  }
}
```

</details>

---

## Interactive COOP + MitID Login

COOP's OAuth client (`client_id=mobile-app`) hands off MitID authentication via mobile app-links (`app.coop.dk/mitid-authentication` and `coop-member://callback/mitid-result`), which cause desktop browsers to fall back to a download page if clicked directly.

The built-in TUI (`npm run login` locally, or `docker exec -it coop-mcp node dist/cli.js login` in Docker) unwraps those links automatically across 4 steps:

> [!WARNING]
> 1. **Keep browser DevTools (`F12`) CLOSED** while logging in — MitID's web client pauses in a `debugger;` loop if DevTools is open.
> 2. **Do NOT click "Fortsæt" or "Fortsæt til Coop appen"** in the browser — paste the browser's address-bar URL into the TUI instead.
> 3. **Act quickly on Step 3** — Ory Hydra's `login_verifier` expires after roughly 1–2 minutes. Open the unwrapped Step 3 OAuth URL right away.

### Step-by-Step Walkthrough

1. **Step 1 — Email / Phone**:
   - Open the **Authorization URL** printed by the TUI in your browser and enter your COOP email/phone.
   - When the browser stops on **"Log ind med MitID"** (`https://idp.coopdk.lobyco.net/ui/login/.../mit-id?...`), **do not click Fortsæt**. Copy the full address-bar URL and paste it into the TUI.
2. **Step 2 — MitID**:
   - The TUI unwraps the direct `https://idp.coopdk.lobyco.net/api/web/v1/Session?...` URL.
   - Open it in the **same browser tab** and approve the login in your MitID app.
   - When the browser lands on **"Fortsæt til Coop appen"** (`.../deep-link-confirmation?...`), **do not click the button**. Copy the full address-bar URL and paste it into the TUI immediately.
3. **Step 3 — Finish OAuth**:
   - The TUI unwraps the final `https://auth.coopdk.lobyco.net/oauth2/auth?...` URL.
   - Open it right away in the **same browser tab**. Your browser will redirect to `https://mobile-app/auth-redirect?code=...&state=...` and display a *"can't reach this page"* error (this is expected!).
   - Copy that full `https://mobile-app/auth-redirect?code=...` URL from the address bar and paste it into the TUI.
4. **Step 4 — Done**:
   - Tokens are saved to disk (`0600`) and the TUI displays a connection summary card.

**TUI Shortcuts:** type `r` (or `restart`) anytime to generate a fresh PKCE session, or `q` (or `quit` / `Ctrl+C`) to cancel without modifying existing tokens.

Check login status or test a manual token refresh anytime:

```bash
npm run status          # formatted status card in TTY, JSON when piped
node dist/cli.js status --json
npm run refresh         # manually refresh & rotate the COOP token now
```

<details>
<summary><strong>Alternative: Authenticate from inside Claude</strong> (<code>coop_login_start</code> + <code>coop_login_complete</code>)</summary>

You can also ask Claude to run `coop_login_start`, follow the same steps in your browser, and paste intermediate (`mit-id` / `deep-link-confirmation`) or final (`mobile-app/auth-redirect`) URLs to Claude so it passes them to `coop_login_complete`.

</details>

---

## Self-Hosting for Claude Mobile (Docker / Unraid + Cloudflare Tunnel)

Claude Mobile (iOS/Android) connects to remote MCP servers added as **Custom Connectors** on your `claude.ai` account. Multi-arch Docker images (`linux/amd64` and `linux/arm64`) are built automatically by [GitHub Actions](.github/workflows/docker-publish.yml) on every push to `main` (and `v*.*.*` tags) and published to GitHub Container Registry:

```text
ghcr.io/teketa/coop-denmark-mcp:latest
```

> [!NOTE]
> After your first GitHub Actions run pushes the image, open your repository's **Packages → coop-denmark-mcp → Package settings → Change visibility** on GitHub and set it to **Public** so Unraid/Docker can pull it without authentication (or run `docker login ghcr.io` on the host if you prefer keeping the package private).

### 1. Generate a Secret Access Token

Because the server is exposed over HTTPS via Cloudflare Tunnel, HTTP mode enforces authentication using `MCP_ACCESS_TOKEN` (minimum 16 characters):

```bash
openssl rand -hex 32
```

Keep this token secret — you will put it in `.env` and enter it once when authorizing Claude.

### 2. Prepare Storage, Compose & Environment

The container runs as the non-root `node` user (`UID:GID 1000:1000`). On Unraid/Linux, you don't need to clone the full repository — just download [`docker-compose.yml`](docker-compose.yml) and [`.env.example`](.env.example):

```bash
mkdir -p /mnt/user/appdata/coop-mcp
chown -R 1000:1000 /mnt/user/appdata/coop-mcp
cd /mnt/user/appdata/coop-mcp

curl -fsSL -O https://raw.githubusercontent.com/Teketa/COOP-Denmark-MCP/main/docker-compose.yml
curl -fsSL -o .env https://raw.githubusercontent.com/Teketa/COOP-Denmark-MCP/main/.env.example
```

> [!TIP]
> If you prefer Unraid's `nobody:users` ownership (`99:100`), add `user: "99:100"` to `docker-compose.yml` and `chown -R 99:100 /mnt/user/appdata/coop-mcp`.

Edit `.env`:

```dotenv
MCP_ACCESS_TOKEN=<paste-your-openssl-rand-hex-32-token>
MCP_PUBLIC_URL=https://coop.example.com
COOP_PREFERRED_CHAINS=SuperBrugsen,365discount
```

### 3. Pull & Start the Container

```bash
docker compose pull
docker compose up -d
```

To update later when a new image is published on GitHub:

```bash
docker compose pull && docker compose up -d
```

Verify the local health endpoint:

```bash
curl http://127.0.0.1:3000/health
# {"status":"ok","service":"coop-mcp"}
```

<details>
<summary><strong>Alternative: Unraid Docker UI (Add Container) or Building Locally</strong></summary>

- **Unraid Docker UI**: Create a new container with Repository `ghcr.io/teketa/coop-denmark-mcp:latest`, port mapping `3000 -> 3000`, path `/mnt/user/appdata/coop-mcp -> /data`, and variables `MCP_ACCESS_TOKEN`, `MCP_PUBLIC_URL`, and `COOP_PREFERRED_CHAINS`.
- **Build locally from source**: Clone the repo, uncomment `build: .` in `docker-compose.yml`, and run `docker compose up -d --build`.

</details>

### 4. Configure Cloudflare Tunnel

In **Cloudflare Zero Trust → Networks → Tunnels → Public Hostname**:

- **Subdomain**: `coop` (or your chosen subdomain)
- **Domain**: `example.com`
- **Service Type**: `HTTP`
- **URL**: `<your-unraid-lan-ip>:3000` (or `coop-mcp:3000` if `cloudflared` shares the Docker network)

Wait ~30 seconds and verify external reachability:

```bash
curl https://coop.example.com/health
```

### 5. Log into COOP Inside the Container

```bash
docker exec -it coop-mcp node dist/cli.js login
```

Tokens are saved to `/data/tokens.json` on the mounted volume (`/mnt/user/appdata/coop-mcp/tokens.json`) and persist across container recreates and rebuilds.

### 6. Connect Claude (`claude.ai` → Syncs Automatically to Claude Mobile)

1. Open **https://claude.ai** in a browser (signed into the same account as your Claude Mobile app).
2. Go to **Settings → Connectors → Add custom connector**.
3. Enter:
   - **Name**: `COOP Discounts`
   - **Remote MCP server URL**: `https://coop.example.com/mcp`
4. Click **Add** / **Connect**. Claude will redirect to `https://coop.example.com/authorize`.
5. Enter your **`MCP_ACCESS_TOKEN`** (never your COOP password) and click **Authorize**.
6. Open the **Claude Mobile** app (iOS/Android) — **COOP Discounts** is now available in the chat tools/connectors menu (`+`).

---

## Configuration

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `COOP_PREFERRED_CHAINS` | No | *(empty)* | Comma-separated store priority order (e.g., `SuperBrugsen,365discount`). Falls back to your account's COOP chain preferences if unset. |
| `COOP_TOKEN_FILE` | No | `~/.config/coop-mcp/tokens.json` (`/data/tokens.json` in Docker) | File path for COOP OAuth tokens (`0600` permissions). |
| `COOP_API_BASE_URL` | No | `https://api.coopdk.lobyco.net/` | Override Lobyco `AppConfiguration` root URL. |
| `MCP_ACCESS_TOKEN` | HTTP only | *(none)* | Secret protecting remote HTTP mode (min 16 chars). Used for both OAuth 2.1 approval and static `Authorization: Bearer` headers. |
| `MCP_PUBLIC_URL` | HTTP only | `https://coop.example.com` *(set in `.env`)* | Public HTTPS origin used for OAuth 2.1 metadata, issuer URLs, and host allow-listing. |
| `MCP_STATE_FILE` | No | `oauth-state.json` beside `COOP_TOKEN_FILE` (`/data/oauth-state.json` in Docker) | Persistent storage for registered OAuth 2.1 clients, access tokens, and refresh tokens. |
| `MCP_ALLOWED_HOSTS` | No | *(derived from `MCP_PUBLIC_URL` + localhost)* | Comma-separated extra hostnames allowed in the HTTP `Host` header (DNS-rebinding protection). |
| `PORT` | No | `3000` | HTTP server listen port (`dist/http.js`). |
| `HOST` | No | `0.0.0.0` | HTTP server bind interface (`dist/http.js`). |

---

## Session Persistence & Security

### Does it stay logged in?

Yes — both sides auto-refresh and persist to `/data` (or `~/.config/coop-mcp`):

- **COOP account session (`tokens.json`)**: Access tokens typically last **7 days** and refresh automatically using the `offline_access` refresh token. In HTTP/Docker mode, a built-in background keep-alive checks every **6 hours** and proactively refreshes the token when it is within **24 hours** of expiring (keeping sliding refresh tokens alive even when you don't talk to Claude for weeks; disable with `COOP_KEEPALIVE_DISABLED=true`). You only need to re-run `login` if COOP revokes the session. You can also test a manual refresh anytime with `docker exec coop-mcp node dist/cli.js refresh`.
- **Claude Mobile ↔ MCP connection (`oauth-state.json`)**: OAuth 2.1 issues **24-hour** access tokens paired with **90-day** refresh tokens stored on disk.

### Security Model

- **OAuth 2.1 + PKCE (`S256`) + Dynamic Client Registration** for `claude.ai` / Claude Mobile, plus **static Bearer** support for CLI/scripted MCP clients.
- **Timing-safe secret comparison** (`crypto.timingSafeEqual` on SHA-256 digests), **5-attempt brute-force lockout** per `/authorize` session, and **`0600` file permissions** on token/state JSON files.
- **Secret rotation kills active sessions**: Updating `MCP_ACCESS_TOKEN` and restarting the server invalidates all previously persisted OAuth 2.1 access and refresh tokens via a stored secret fingerprint check.
- **Zero COOP credential storage**: Your COOP password/MitID session never touches this server — only scoped OAuth tokens are stored.

---

## Available MCP Tools

### Authentication

| Tool | Description |
| --- | --- |
| `coop_auth_status` | Check COOP auth status, token expiry, `COOP_PREFERRED_CHAINS`, and public API reachability |
| `coop_login_start` | Start COOP OAuth2 + PKCE flow and return the authorization URL |
| `coop_login_complete` | Unwrap intermediate MitID links or exchange the final redirect URL / code for tokens |
| `coop_import_token` | Import an existing COOP `refresh_token` (recommended) or `access_token` directly |

### Stores & Chains

| Tool | Description |
| --- | --- |
| `list_chains` | List all COOP store chains, IDs, sort ranks, preferred flags, and legacy chain merges |
| `find_stores` | Search physical COOP stores by `search_text`, `chains`, or GPS (`latitude`, `longitude`, `radius_meters`) |

### Discounts & Flyers

| Tool | Description |
| --- | --- |
| `get_discounts` | Pull **Personlige Tilbud**, **Medlemstilbud**, and **Avisen** grouped and sorted by store (`types`, `chains`, `preferred_chains`, `only_unactivated`, `only_activated`, `search`, `include_expired`) |
| `get_personal_offers` | Focused view of **Personlige Tilbud** grouped and sorted by store |
| `get_member_offers` | Focused view of **Medlemstilbud** grouped and sorted by store |
| `get_leaflets` | Focused view of **Avisen** (weekly flyer catalogs) grouped and sorted by store |
| `get_leaflet_offers` | Inspect a single leaflet offer (`offer_id`) or extract structured grocery offers from a catalog's Incito/Tjek flyer |

### Coupon Actions

| Tool | Description |
| --- | --- |
| `activate_personal_offer` | Activate a single personal coupon by `coupon_id` |
| `deactivate_personal_offer` | Deactivate an activated personal coupon by `coupon_id` |
| `activate_personal_offers_for_store` | Batch-activate unactivated personal coupons for selected `chains` or explicit `coupon_ids` (supports `dry_run` and `max_count`) |

---

## Example Prompts

- *"Vis mine Personlige Tilbud, Medlemstilbud og Avisen sorteret efter SuperBrugsen og 365 discount."*
- *"Hvilke personlige tilbud har jeg i 365 discount denne uge, og hvilke mangler at blive aktiveret?"*
- *"Aktivér alle mine personlige tilbud til SuperBrugsen og 365 discount."*
- *"Check this week's SuperBrugsen Avisen flyer for chicken, dairy, or coffee deals and help me plan a shopping list."*
- *"Find COOP stores near Aarhus within 3 km."*

---

## Troubleshooting

<details>
<summary><strong>Browser DevTools paused on <code>function a0h(C,v)...</code> during MitID</strong></summary>

MitID's web client intentionally triggers a `debugger;` trap whenever DevTools (`F12`) is open. Close DevTools, refresh/reopen the unwrapped Step 2 `Session` URL (or type `r` in the TUI to restart), and complete MitID without DevTools open.

</details>

<details>
<summary><strong>Browser landed on <code>https://medlem.coop.dk/coop-app/?cid=deeplink</code></strong></summary>

That happens when clicking **Fortsæt** or **Fortsæt til Coop appen** on a desktop browser. Press your browser's **Back** button once or twice to return to `idp.coopdk.lobyco.net/ui/login/...`, copy the URL without clicking the button, and paste it into the TUI (or type `r` in the TUI to restart cleanly).

</details>

<details>
<summary><strong><code>The login verifier has already been used, has not been granted, or is invalid</code></strong></summary>

COOP's `login_verifier` expires quickly (around 1–2 minutes) and is single-use. Type `r` in the login TUI to start a fresh attempt and open the Step 3 OAuth URL immediately after MitID finishes.

</details>

<details>
<summary><strong>Docker container cannot write <code>/data/tokens.json</code> (EACCES)</strong></summary>

Ensure the host volume directory is owned by UID/GID `1000:1000` (the non-root `node` user inside the image):

```bash
chown -R 1000:1000 /mnt/user/appdata/coop-mcp
```

</details>

<details>
<summary><strong>How to revoke Claude Mobile's access</strong></summary>

Change `MCP_ACCESS_TOKEN` in `.env` to a new random secret (`openssl rand -hex 32`) and restart the container (`docker compose up -d`). Existing OAuth tokens in `oauth-state.json` fail the secret fingerprint check immediately.

</details>

---

## Project Structure & Development

```text
COOP-Denmark-MCP/
├── .github/workflows/
│   └── docker-publish.yml  # CI test + multi-arch GHCR Docker publish
├── src/
│   ├── auth.ts          # COOP OAuth2 + PKCE, MitID app-link unwrapping, TokenStore
│   ├── cli.ts           # CLI entrypoint (login TUI, status card/--json, chains)
│   ├── config.ts        # Dynamic AppConfiguration discovery & runtime env settings
│   ├── coop-client.ts   # Lobyco HTTP client (chains, stores, coupons, leaflets, Tjek RPC)
│   ├── discounts.ts     # Store-first sorting, legacy 365 merging, markdown formatting
│   ├── http-auth.ts     # Persistent OAuth 2.1 + PKCE server for remote HTTP MCP
│   ├── http.ts          # Express Streamable HTTP MCP server (/mcp, /health, /authorize)
│   ├── index.ts         # Local stdio MCP server entrypoint
│   ├── login-tui.ts     # Interactive 4-step terminal login UI
│   ├── server.ts        # MCP server tool definitions (14 tools)
│   └── types.ts         # TypeScript domain & API models
├── test/                # Node native test runner suite (auth, client, discounts, TUI, MCP, HTTP)
├── Dockerfile           # Multi-stage Node 22 Alpine image (non-root node user)
├── docker-compose.yml   # Unraid / Docker Compose service definition
└── .env.example         # Environment variable template
```

### NPM Scripts

| Script | Command | Description |
| --- | --- | --- |
| `npm run build` | `tsc` | Compile TypeScript into `dist/` |
| `npm test` | `tsc -p tsconfig.test.json && node --test dist-test/test/*.test.js` | Compile and run all unit & integration tests |
| `npm run login` | `node dist/cli.js login` | Launch the interactive 4-step COOP login TUI |
| `npm run status` | `node dist/cli.js status` | Show COOP session status card (or JSON when piped) |
| `npm run refresh` | `node dist/cli.js refresh` | Manually refresh and rotate the saved COOP token |
| `npm run chains` | `node dist/cli.js chains` | Fetch and print live COOP chain metadata |
| `npm start` | `node dist/index.js` | Start MCP server over `stdio` |
| `npm run start:http` | `node dist/http.js` | Start remote Streamable HTTP MCP server |

---

## Reverse-Engineered API Notes

<details>
<summary><strong>COOP Denmark Lobyco & Tjek endpoints discovered from <code>Coop_26.14.1_7603114.apk</code></strong></summary>

- **Service Discovery**: `GET https://api.coopdk.lobyco.net/appconfig/v1/AppConfiguration` (`{ data: { oidc, endpoints, ... } }`) provides OIDC URLs, `mobile-app` client config, required scopes/audiences, and per-service `Ocp-Apim-Subscription-Key` headers.
- **Stores & Chains**: `store` service → `GET v3/chains` (unauthenticated) and `GET v3/stores`.
- **Chain Preferences**: `dataplatformApi` service → `GET v1/chain-preferences`.
- **Personlige Tilbud & Medlemstilbud**: `promotion` service → `GET v2/coupons` (`offerType`: `"personalOffer"` vs `"memberOffer"`), `POST v2/coupons/{couponId}/activate`, `POST v2/coupons/{couponId}/deactivate`.
- **Avisen (Weekly Leaflets)**: `leaflet` service → `GET v1/catalogs`, `GET v1/catalogs/{catalogId}/offer/{offerId}`, plus `POST https://squid-api.tjek.com/v4/rpc/get_offers` (with `page_size <= 24` pagination) to extract individual product offers from Incito flyers.
- **Compatibility Headers**: Authenticated requests include `X-Lobyco-Client-App-Version: 26.14.1` alongside the service subscription key.

</details>

---

> [!NOTE]
> **Disclaimer:** This is an independent, unofficial tool for personal grocery planning. It is not affiliated with or endorsed by Coop Danmark A/S or Lobyco. Use responsibly with your own COOP account.
