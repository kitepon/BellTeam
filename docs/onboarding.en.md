# First-Time Onboarding & Optional Features

**English** · [日本語](onboarding.md)

Once the container is running, native apps (iPhone, iPad, Mac, Windows, Linux, and Android) can connect directly from the same machine (`http://localhost:18891`) or across your local network (`http://<LAN-IP>:18891`). *(The standalone browser Web UI was retired on 2026-11-22; the HTTP port operates as the API/SSE gateway and embedded Workspace panel host for native apps.)* Connections through a public domain protected by Cloudflare Access authenticate with Cloudflare Access JWT verification.

During first-time setup in the app, all you need to do is pick your initial AI harness (**Claude, Codex, Grok, or Cursor**) and complete official vendor sign-in. *(Once initial setup is complete, all 5 supported harnesses — including **Antigravity** via official `agy acp` — are available in **AI Authentication** under Settings and when creating or editing members.)* If the chosen harness CLI is not yet installed (`not_installed`), selecting it (`POST /api/setup/harness`) automatically installs the latest official CLI into `/home/bell/.local` and proceeds straight to official authentication (if installation fails, you can retry via `POST /api/setup/install`). The Guide Bot profile ships in the public distribution and is instantiated using your chosen harness. Authentication is driven by Aiterm launching the official CLI while you complete login on the vendor's official web page — BellTeam never owns vendor auth commands, screen scraping, or raw credentials.

Right after authentication, the Guide Bot starts a conversation and helps you spin up and try your first AI team (members and a room) from ready-made templates:
- **Development Team**
- **Research & Planning Team**
- **Personal Secretary Team**
- **Custom Team**

Optional integrations can be configured after trying your starter team or whenever you need them. The Guide Bot reads and updates settings and marks onboarding complete via BellTeam MCP, using dedicated masked secret-input cards (`request_secret`) whenever an API key or token is needed. The server itself, onboarding with the Guide Bot, browsing history, JSON export, and administration are free. After initial setup, day-to-day conversations and schedule operations from native apps use a unified monthly subscription (¥980/month tax-included, first month free, unlimited devices across all 6 OSes). For details, see the [Subscription Specification (JA)](subscription.md).

App Settings and BellTeam MCP read and write the exact same optional-feature configuration. Unconfigured features stay cleanly disabled without blocking other features from starting. If an enabled feature encounters an authentication, input, network, or response failure, an explicit error is surfaced for that feature. Saved BellTeam settings take effect live without restarting the container.

Enabling Cloudflare Access preserves direct LAN access. Direct-connection **Owner** privileges are restricted strictly to peers on the same local network (including in-container loopback); callers arriving directly from a public address are never granted Owner status regardless of what `Host` header they present (`SEC-049`). When Call Bridge MCP registration changes, active members finish their current turn before closing their session and pick up the updated registration on their next message — no container restart is required.

| Optional Feature | Required Configuration | Behavior When Disabled |
| --- | --- | --- |
| Automatic Room Responder Selection (`routing`) | TypeSafe API key | Select room responders manually |
| Call Bridge (`callBridge`) | Call Bridge MCP URL in Settings; the shared token goes into [Auth Mediation](#call-bridge-token-lives-in-auth-mediation) | Call Bridge MCP is not registered |
| Remote Access (`cloudflare`) | Cloudflare Access team domain, audience (AUD), and public URL | Direct LAN / localhost connection only |
| Diagnostics Integration (`diagnostics`) | Diagnostics API shared key | External diagnostics API stays closed; internal logs continue |
| Push Notifications (`notifications`) | Notification relay service URL | Push notifications are not sent |

Apple APNs private keys remain exclusively on the operator's notification relay service and are never distributed inside user containers.

### Call Bridge token lives in Auth Mediation

BellTeam Settings holds only the Call Bridge MCP URL. Auth Mediation keeps the shared token and adds it to the server's calls. This requires a 1Password account and a service account that can read the named vault.

1. Create a vault and a read-only service account in 1Password.
2. On the host, run `install.sh auth-owner --admin <admin Bot ID> --vault <vault name>`.
3. Give that Bot the service account token through a secret input; the Bot passes it to `auth-admin token-set` on stdin (`use_secret`).
4. Create the vault item `http call-bridge-mcp-bellteam` (URL and token), and have the admin Bot grant it to the BellTeam server. Item fields and the grant command are in the [Auth Mediation setup](architecture/modules/auth-mediation/README.md#per-installation-owner-f2-target-contract).
5. Enter only the URL in BellTeam Settings.

## Setup & Settings HTTP API

- `GET /api/setup`: Returns `phase` (`select_harness` · `authenticate` · `ready`), `harness`, `harnesses` (array of `{id, name}`), `guideBotId`, `complete`, and `auth`. `auth` reflects Aiterm's public authentication state (`status`: `waiting` · `authenticated` · `blocked` · `failed`, `url`, `user_code`, `input_required`, `message`, or `null` before start).
- `POST /api/setup/harness`: Accepts `{harness}`, installs the CLI into `/home/bell/.local` if needed, and starts official vendor authentication.
- `POST /api/setup/auth/input`: Forwards `{text}` or `{key}` to the official authentication terminal only when interactive code/input is required.
- `POST /api/setup/start`: Verifies effective authentication status and starts the onboarding conversation with the Guide Bot.
- `POST /api/setup/complete`: Marks initial setup complete.
- `GET /api/session`: Returns `authenticated` and `authMode` (`local` · `cloudflare`).
- `GET /api/settings`: Returns `{settings: [...]}`. Each setting entry contains `id`, `title`, `enabled`, `status` (`unconfigured` · `disabled` · `enabled`), and `fields`. Each field contains `key`, `label`, `secret`, `value`, and `configured` (for `secret: true` fields, `value` is always empty). Primary setting IDs are `routing`, `callBridge`, `cloudflare`, `diagnostics`, `notifications`, and `thinkingDisplay`.
- `PATCH /api/settings/<id>`: Accepts `{enabled, values, secretRequestId?}` and returns `{setting}`. Raw secret strings are rejected over MCP; secrets must be submitted by the user through a `request_secret` card (`toolId="bellteam-settings"`) and referenced via `secretRequestId`. Neither secret values nor their storage paths are returned in responses.

Primary feature field keys:
- `routing`: `apiKey`
- `callBridge`: `url`
- `cloudflare`: `teamDomain`, `audience`, `publicUrl`
- `diagnostics`: `key`
- `notifications`: `relayUrl`

## Persistence & Acceptance Contract

The canonical store for optional features is `shared/tools/bellteam-settings/settings.json` inside persistent storage. Legacy environment variables migrate once on initial boot and never overwrite saved settings on subsequent restarts. Initial harness and Guide Bot mapping is stored in `shared/onboarding.json`, while member profiles use the standard `/srv/bellteam/bots/<bot-id>/` storage layout.

Acceptance baseline: Aiterm's public authentication entrypoint must be reachable from the public BellTeam distribution, the server must boot cleanly from empty storage with all optional features unconfigured, and harness selection, official vendor sign-in, and a live Guide Bot reply must succeed end-to-end. For initial Docker & server setup, see the [Server Installation Guide](server-installation.en.md).
