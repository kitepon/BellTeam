# Getting Started with BellTeam from the App

**English** · [日本語](https://github.com/kitepon/BellTeam/blob/main/docs/server-installation.md)

The BellTeam server runs on a **Mac, Windows PC, or Linux machine** (phones and tablets connect to that PC and cannot host the server alone). If your server is already running, enter its URL on the app's connection screen.

## Let an AI Set It Up (Recommended)

If you already use an AI agent that can run commands on your PC (such as Claude Code, Codex, or Cursor), paste the URL and request below:

```text
https://github.com/kitepon/BellTeam
Please set this up for me
```

When it finishes and prints a `http://...:18891` URL in your terminal, return to the app, enter that URL, and choose your first AI.

<!-- MANUAL_SETUP_START -->

## Set It Up Yourself (3 Steps on Your PC)

### 1. Install and Start Docker on Your PC

- **Mac**: Install and start [Docker Desktop for Mac](https://docs.docker.com/desktop/setup/install/mac-install/).
- **Windows**: Install [Docker Desktop for Windows](https://docs.docker.com/desktop/setup/install/windows-install/) with [WSL 2 integration](https://docs.docker.com/desktop/features/wsl/) enabled, then run Step 2 in your WSL terminal (such as Ubuntu).
- **Linux**: Install [Docker Engine](https://docs.docker.com/engine/install/) (26+) and [Docker Compose](https://docs.docker.com/compose/install/linux/).

If Docker is already running on your PC, skip straight to Step 2.

### 2. Start BellTeam

Open a terminal on your PC (Terminal on Mac, or your WSL terminal on Windows) and run the command below. The first download takes a few minutes.

```sh
mkdir -p ~/bellteam-server && cd ~/bellteam-server &&
curl -fL https://raw.githubusercontent.com/kitepon/BellTeam/main/distribution/server/compose.yaml -o compose.yaml &&
curl -fL https://raw.githubusercontent.com/kitepon/BellTeam/main/distribution/server/install.sh -o install.sh &&
sh install.sh
```

When finished, the terminal prints your connection URLs (currently with Japanese labels, plus a QR code if `qrencode` is installed) — copy the `http://...:18891` URL:

```text
BellTeamを起動しました。BellTeamのアプリの接続先に http://localhost:18891 を指定してください（ブラウザ版は終了しました）。
このマシンのLAN接続先候補: http://192.168.1.25:18891
```

### 3. Enter That URL in the App and Pick Your First AI

- **On the same Mac or PC**: Enter `http://localhost:18891` (or select the local BellTeam shortcut if the app already detected it).
- **On an iPhone, iPad, Android device, or another PC**: Enter the `http://192.168.x.x:18891` LAN URL printed in Step 2, or scan the terminal QR code (if no LAN URL was printed, check your PC's Wi-Fi/LAN IP address; do not enter `localhost` on a phone or tablet).

Tap **Continue**, pick your first AI (**Claude, Codex, Grok, or Cursor**, plus **Antigravity** where available), and sign in on its official page. Once signed in, the Guide Bot will help you create your first AI team. The server, initial Guide Bot setup, browsing, and export are free (use your own AI vendor accounts; everyday app conversations follow the in-app subscription guide with a free first month for new subscribers).

## Can't Connect?

- **PC and Docker running**: Make sure your server PC is awake, Docker is running, and `sh install.sh` finished without errors (if opening `http://localhost:18891` in a browser on the server PC shows a short browser-version retirement notice, the server is healthy — connect with the BellTeam app).
- **Same Wi-Fi and Local Network permission**: Confirm your phone or tablet is on the same Wi-Fi/LAN as the server PC, and allow **Local Network** access if your OS prompts you.
- **PC firewall (`18891`)**: If `http://localhost:18891` responds on the server PC itself but another device cannot connect, allow inbound TCP port `18891` in your PC's firewall.

## Remote Access, Updates & Server Settings

Keep your server PC and Docker running while using BellTeam (conversations and settings are saved automatically in `~/bellteam-server/runtime` and Docker volumes, and routine updates run from **Update** inside the app).

- Remote access outside your LAN (Cloudflare Access) and optional integrations: [First-Time Onboarding & Optional Features](https://github.com/kitepon/BellTeam/blob/main/docs/onboarding.en.md)
- Command-line updates, `compose.override.yaml` customization, backups, and recovery: [Server Administration Guide](https://github.com/kitepon/BellTeam/blob/main/docs/server-administration.en.md)
