# Getting Started with BellTeam from the App

**English** · [日本語](server-installation.md)

BellTeam connects native apps on iPhone, iPad, Mac, Android, Windows, and Linux to an AI team running on your own PC or server. After downloading the app, set up your server first. If you already have a BellTeam server running, enter its connection URL in the app to connect right away.

You cannot host the BellTeam server on an iPhone or iPad alone — prepare a Mac, Windows PC, or Linux server. AI services run under your own vendor accounts.

## Let an AI Set It Up for You

If you already use an AI coding or terminal agent that can operate your PC or server, pass it the GitHub repository URL and a short setup request — in most environments it will handle the installation end-to-end:

```text
https://github.com/kitepon/BellTeam
Please set this up for me
```

*(In the in-app setup guide, you can copy or share the repository URL and prompt together in one tap. To set it up yourself, follow the steps below.)*

## 1. Prepare Docker on Your PC

- **Mac**: Install and launch Docker Desktop following the [official Docker Desktop for Mac guide](https://docs.docker.com/desktop/setup/install/mac-install/).
- **Windows**: Install Docker Desktop following the [official Docker Desktop for Windows guide](https://docs.docker.com/desktop/setup/install/windows-install/). Enable [WSL 2 integration](https://docs.docker.com/desktop/features/wsl/), and run all subsequent commands inside a WSL terminal (such as Ubuntu).
- **Linux**: Install [Docker Engine](https://docs.docker.com/engine/install/) (version 26 or later, supporting volume `subpath`) and the [Docker Compose plugin](https://docs.docker.com/compose/install/linux/).

Check the official Docker documentation for system requirements, licensing, and supported OS versions. If Docker and Docker Compose are already installed on your machine, you can use your existing setup.

Once installed, open a terminal as the user who will run BellTeam and verify both commands:

```sh
docker version
docker compose version
```

Confirm that `docker version` prints both `Client` and `Server`, and that `docker compose version` prints a Compose version. If the client cannot reach the server daemon, verify that Docker is running and that your user account has permission to access Docker. If `docker compose` is not found, install the Compose plugin using the official OS guide above (on Linux manual installs, place it in the official CLI plugin path and verify under the same user).

## 2. Start BellTeam

Open a terminal on your PC (Terminal on Mac, or your WSL terminal on Windows) and run:

```sh
mkdir -p ~/bellteam-server
cd ~/bellteam-server
curl -fL https://raw.githubusercontent.com/kitepon/BellTeam/main/distribution/server/compose.yaml -o compose.yaml &&
curl -fL https://raw.githubusercontent.com/kitepon/BellTeam/main/distribution/server/install.sh -o install.sh &&
sh install.sh
```

This creates `~/bellteam-server`, downloads the public deployment files, pulls the prebuilt container image from GitHub Container Registry (`ghcr.io/kitepon/bellteam-server:latest`), starts the server, and verifies that it is healthy. The initial image download may take a few minutes. If an error appears, check the terminal output — if Docker cannot connect, ensure the Docker daemon is running and accessible to your user.

If you prefer to download the files manually, save [compose.yaml](https://raw.githubusercontent.com/kitepon/BellTeam/main/distribution/server/compose.yaml) and [install.sh](https://raw.githubusercontent.com/kitepon/BellTeam/main/distribution/server/install.sh) into the same folder and run `sh install.sh` there. No `.env` file or extra feature configuration is needed for initial setup.

## 3. Enter the Server URL in the App

Once `install.sh` finishes, return to the BellTeam app and enter your server URL in the connection field:

- **On the same Mac or PC running the server**: `http://localhost:18891`
- **From an iPhone, iPad, Android device, or another computer**: `http://<server-PC-LAN-IP>:18891`

Check your PC's network settings (or the URL and QR code printed at the end of `install.sh`) for its LAN IP address. For example, if your PC's LAN IP is `192.168.1.25`, enter `http://192.168.1.25:18891`. Make sure your phone/tablet and the server PC are connected to the same Wi-Fi or LAN. Do not enter `localhost` on an iPhone or iPad — `localhost` points to the phone itself rather than your PC.

If the app cannot connect:
1. Open `http://localhost:18891` in a browser on the server PC itself. Seeing the browser Web UI retirement notice (`410`) confirms that the BellTeam server is up and listening.
2. Check that your PC's firewall allows inbound connections on TCP port `18891`.
3. If your OS prompts you to allow **Local Network** access for the BellTeam app, allow it.

## 4. Pick Your First AI

After connecting, choose your first AI harness from **Claude, Codex, Grok, or Cursor** and sign in on the official vendor page opened by the app. Once authenticated, the built-in Guide Bot will walk you through creating your first AI team members, rooms, and optional integrations. *(After initial setup, you can manage all 5 supported harnesses — including **Antigravity** via official `agy acp` — from **AI Authentication** in Settings and per-member configuration.)*

Inside the isolated container, BellTeam members run Claude Code in **Bypass Permissions** mode so autonomous work does not block on per-command prompts. To enable this cleanly inside the container, BellTeam pre-populates Claude Code's initial onboarding flag and bypass confirmation prompt (`hasCompletedOnboarding` in `~/.claude.json` and `skipDangerousModePermissionPrompt` in `~/.claude/settings.json`). BellTeam never auto-accepts vendor Terms of Service updates on your behalf.

The BellTeam server itself is free and MIT-licensed (the legacy standalone browser Web UI has been retired). Initial onboarding with the Guide Bot, browsing conversation history, JSON export, and server administration are free. Day-to-day AI conversations and schedule edits from native apps follow the in-app subscription guide (unified App Store / Google Play monthly subscription, first month free, unlimited devices across all 6 OSes). Prepare your own AI vendor accounts and any external service accounts you choose to connect.

## Ongoing Operation

If you shut down the host PC or stop Docker, native apps will not be able to reach your server. Conversations, settings, workspaces, and AI CLI credentials are stored inside `./runtime` in your install directory and dedicated Docker volumes — keep these intact across updates.

### Additional Configuration & Updates

You can customize environment variables, extra bind mounts, exposed ports, memory limits, or companion services by placing a `compose.override.yaml` file in your install directory. Docker Compose layers it automatically over the distributed `compose.yaml`. Follow the examples in [Additional Configuration with Docker Compose](server-administration.en.md#additional-configuration-with-docker-compose), adding only the fields you need if an override file already exists. Relative paths resolve from the folder containing `compose.yaml`; to combine multiple Compose files (such as the optional isolated browser sidecar), use `COMPOSE_FILE` in `.env` as shown in that guide.

To update from the command line, run the following inside your existing install directory. It refreshes only the two distributed files (`compose.yaml` and `install.sh`) while preserving your `.env`, override files, and stored data. Active member turns stop when the container restarts, so wait for running tasks to finish before updating:

```sh
curl -fL https://raw.githubusercontent.com/kitepon/BellTeam/main/distribution/server/compose.yaml -o compose.yaml &&
curl -fL https://raw.githubusercontent.com/kitepon/BellTeam/main/distribution/server/install.sh -o install.sh &&
docker compose config --quiet &&
sh install.sh
```

To move your install directory to a new folder while keeping your existing data in place, follow [Updating Only the Install Directory](server-administration.en.md#updating-only-the-install-directory) — keep the same Compose project name, underlying storage paths, and volume names before running the installer, and point any extra bind mounts to absolute paths. Retain the old folder and saved `.bellteam-compose.*` generations while referenced, and never point an update of an existing environment at empty storage paths.

Resolved Compose snapshots can contain secret values: **never paste full resolved configurations or `.bellteam-compose.*` contents into public issues or support posts.**

For bind IP selection, volume naming, pinned image digests, optional isolated Chromium sidecar setup, and per-module vs. full-body updates, see the [Server Administration Guide](server-administration.en.md). In bundled releases, `sh install.sh` starts the main server alongside `module-installer` and `container-updater` with no extra host daemon setup required. After initial onboarding, open **Update** in the app to inspect update plans and results per module or for the server body. Only `container-updater` holds the Docker socket (which carries elevated host container/volume privileges); the `bellteam` server, Bots, and `module-installer` never receive the Docker socket. If you explicitly pin an older server image and see `MODULE_INSTALLER_NOT_BUNDLED`, that image predates bundled module updates while normal server operation continues unaffected.

For remote access outside your LAN (via Cloudflare Access) and optional integrations, see [First-Time Onboarding & Optional Features](onboarding.en.md). Direct connections on the same LAN work out of the box without configuring those options.
