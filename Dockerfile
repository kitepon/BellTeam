# mcp-lazy（MCPを使う時だけ本体を起こす中継。担当レオナ）。npmの同名パッケージは別の製品なので、公開リポジトリの最新mainからビルドする（Owner 2026-11-08: 同梱物は固定しない）。
FROM golang:trixie AS mcp-lazy
RUN git clone --depth 1 https://github.com/kitepon/mcp-lazy.git /src \
  && cd /src \
  && CGO_ENABLED=0 go build -buildvcs=false -trimpath -ldflags '-s -w' -o /out/mcp-lazy .

FROM docker:cli AS docker-client

FROM node:current-trixie AS harnesses

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git procps tmux \
     sudo python3 python3-pip python3-venv python3-dev build-essential pkg-config \
     cmake rsync ripgrep jq zip unzip zstd iptables \
  && mkdir -p -m 755 /etc/apt/keyrings \
  && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
  && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
  && printf 'deb [arch=%s signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main\n' "$(dpkg --print-architecture)" > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends gh \
  && rm -rf /var/lib/apt/lists/*

# npm itself too (t20 CVEs): the npm bundled with the Node image carries older undici / brace-expansion / glob / minimatch.
ARG AITERM_MCP_VERSION=latest
# KiteTab (owner イサベル), server side: seats drive the built-in browser through bellteam-kitetab. The same pin reaches terminal upkeep as KITETAB_VERSION.
ARG KITETAB_VERSION=1.0.2
ENV KITETAB_VERSION=${KITETAB_VERSION}
# The copies npm bundles are not ours to pin, so a fixed glob/minimatch/tar/postcss-selector-parser replaces older ones right after (BugHub security_update CVEs); the script smoke-tests npm and stops the build on failure.
ARG NPM_BUNDLED_GLOB_VERSION=15.0.20
ARG NPM_BUNDLED_MINIMATCH_VERSION=11.0.31
ARG NPM_BUNDLED_TAR_VERSION=7.5.24
ARG NPM_BUNDLED_POSTCSS_SELECTOR_PARSER_VERSION=7.1.8
COPY scripts/patch-npm-bundled.sh /usr/local/share/patch-npm-bundled.sh
# Floors for fixes a Body must not ship without (throughline prune lock, aiterm Stop); npm still takes the latest release that satisfies them.
RUN aiterm="$AITERM_MCP_VERSION"; if [ "$aiterm" = latest ]; then aiterm='>=0.70.223'; fi; \
  npm install --global npm@latest corepack@latest 'throughline@>=0.32.1' mcp-lazy-codemode@latest "aiterm-mcp@$aiterm" "kitetab@${KITETAB_VERSION}" \
  && npm --version && corepack --version && throughline --version && kitetab --version && mcp-lazy-codemode --version \
  && node -e 'for (const name of ["aiterm-mcp"]) console.log(name, require("/usr/local/lib/node_modules/" + name + "/package.json").version)' \
  && node -e 'const e=require("/usr/local/lib/node_modules/aiterm-mcp/package.json").exports;if(!e["./native-entry"])process.exit(1)' \
  && GLOB_VERSION="$NPM_BUNDLED_GLOB_VERSION" MINIMATCH_VERSION="$NPM_BUNDLED_MINIMATCH_VERSION" TAR_VERSION="$NPM_BUNDLED_TAR_VERSION" POSTCSS_SELECTOR_PARSER_VERSION="$NPM_BUNDLED_POSTCSS_SELECTOR_PARSER_VERSION" sh /usr/local/share/patch-npm-bundled.sh \
  && npm --version
# No AI CLI (Claude Code, Codex, Grok, Cursor) is installed here: the user installs each with 最新版を入れる in AIの認証 into /home/bell/.local (a451, Owner 2026-11-19).
# RTK（担当ドリリー）。~/.localは利用者のCLIの置き場（cursor-cliのvolume）で隠れるため/usr/local/binへ置く。
# SEC-170: 第三者のinstall.shをmasterから取ってrootで実行しない。公式Releaseのtar.gzを、ここに記録したsha256で照合してから展開する。
# 版を上げる時は、版と2つのsha256（rtk-<target>.tar.gzのRelease digest）を一緒に更新する（担当ドリリー）。1文字でも違えばbuildは止まる。
ARG RTK_VERSION=v1.4.0
ARG RTK_SHA256_AMD64=de84bd34266d0bcf78b7a33c94e603611ad29df3eacf8cc24cec411466d141c9
ARG RTK_SHA256_ARM64=ecea6d948997175637c118f5a083353276cd7f5e9e83b14bf687083121473167
ARG RTK_INSTALL_DIR=/usr/local/bin
ARG TARGETARCH
RUN set -eu; arch=${TARGETARCH:-$(dpkg --print-architecture)}; \
  case "$arch" in amd64) target=x86_64-unknown-linux-musl; sha=$RTK_SHA256_AMD64;; arm64) target=aarch64-unknown-linux-musl; sha=$RTK_SHA256_ARM64;; *) echo "RTK: unsupported architecture $arch" >&2; exit 1;; esac; \
  work=$(mktemp -d); \
  curl -fsSL -o "$work/rtk.tar.gz" "https://github.com/rtk-ai/rtk/releases/download/${RTK_VERSION}/rtk-$target.tar.gz"; \
  echo "$sha  $work/rtk.tar.gz" | sha256sum -c -; \
  tar -xzf "$work/rtk.tar.gz" -C "$work" rtk; \
  install -m 0755 "$work/rtk" "$RTK_INSTALL_DIR/rtk"; rm -rf "$work"; \
  rtk --version | grep -F "${RTK_VERSION#v}"
# rclone (MIT) for the data retention destinations (docs/architecture/modules/runtime/data-retention.md). The official release zip,
# checked against the sha256 recorded here; change the version and both sums together.
# Not RCLONE_VERSION: a build ARG is also an env var in RUN, and rclone reads RCLONE_<flag> (here --version, a boolean).
ARG BELLTEAM_RCLONE_VERSION=v1.76.1
ARG RCLONE_SHA256_AMD64=76e009a1d5d9325eeec3f9e0f6140c48f7b06a8cc66cec4d8ce8f1024ffa6c31
ARG RCLONE_SHA256_ARM64=3eef4b7ed3f71f9d8c37ab63939caafb35f61441819bb91c53b4ce5c1181c698
ARG TARGETARCH
RUN set -eu; arch=${TARGETARCH:-$(dpkg --print-architecture)}; \
  case "$arch" in amd64) sha=$RCLONE_SHA256_AMD64;; arm64) sha=$RCLONE_SHA256_ARM64;; *) echo "rclone: unsupported architecture $arch" >&2; exit 1;; esac; \
  work=$(mktemp -d); name=rclone-${BELLTEAM_RCLONE_VERSION}-linux-$arch; \
  curl -fsSL -o "$work/rclone.zip" "https://downloads.rclone.org/${BELLTEAM_RCLONE_VERSION}/$name.zip"; \
  echo "$sha  $work/rclone.zip" | sha256sum -c -; \
  unzip -q "$work/rclone.zip" "$name/rclone" -d "$work"; \
  install -m 0755 "$work/$name/rclone" /usr/local/bin/rclone; rm -rf "$work"; \
  rclone version | grep -F "rclone ${BELLTEAM_RCLONE_VERSION}"
# 1Password CLI for the usage module (UID1001, fixed PATH /usr/local/bin). Latest from 1Password's update feed (no GitHub API);
# the binary runs only after its signature matches 1Password's signing key (fingerprint per developer.1password.com/docs/cli/get-started).
ARG TARGETARCH
RUN set -eu; arch=${TARGETARCH:-$(dpkg --print-architecture)}; work=$(mktemp -d); export GNUPGHOME=$work/g; mkdir -m 700 $GNUPGHOME \
  && version=$(curl -fsSL https://app-updates.agilebits.com/check/1/0/CLI2/en/2.0.0/N | node -e 'const v=JSON.parse(require("fs").readFileSync(0)).version;if(!/^\d+\.\d+\.\d+$/.test(v))process.exit(1);console.log(v)') \
  && curl -fsSL -o $work/op.zip "https://cache.agilebits.com/dist/1P/op2/pkg/v$version/op_linux_${arch}_v$version.zip" \
  && curl -fsSL -o $work/key.asc https://downloads.1password.com/linux/keys/1password.asc \
  && unzip -q $work/op.zip op op.sig -d $work && gpg -q --batch --import $work/key.asc \
  && gpg --batch --status-fd 1 --verify $work/op.sig $work/op 2>/dev/null | grep -Eq '^\[GNUPG:\] VALIDSIG .* 3FEF9748469ADBE15DA7CA80AC2D62742012EA22$' \
  && install -o root -g root -m 0755 $work/op /usr/local/bin/op && rm -rf $work && op --version
COPY --from=mcp-lazy /out/mcp-lazy /usr/local/bin/mcp-lazy
RUN mcp-lazy --version

RUN usermod -l bell -d /home/bell -m node \
  && groupmod -n bell node \
  && printf 'bell ALL=(ALL:ALL) NOPASSWD: ALL\n' > /etc/sudoers.d/bell \
  && chmod 0440 /etc/sudoers.d/bell

USER bell
ENV HOME=/home/bell \
  PATH=/home/bell/.local/bin:/usr/local/bin:/usr/bin:/bin
# An empty, bell-owned place: a NEW cursor-cli volume copies its ownership from here, so the seat user (1000) can install into it.
RUN install -d -m 0755 /home/bell/.local/bin

FROM harnesses AS server
USER root

COPY --from=docker-client /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-client /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
RUN docker --version && docker compose version

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --cache /root/.npm
COPY . .
COPY distribution/server/install-resume-state.sh distribution/server/compose.aiterm-checkpoint.yaml ./
# Bundled prohibition rules: the pinned, sha256-checked upstream Ratchet next to the wrapper (license: config/ratchet-LICENSE).
RUN bash integrations/ratchet/install.sh --in-tree
# The builtin lattice child runs the same pinned Lattice CLI as its signed asset (docs/architecture/modules/runtime/lattice-child.md).
RUN mkdir /tmp/lattice-deps && cp distribution/lattice/package.json distribution/lattice/package-lock.json /tmp/lattice-deps/ \
  && npm ci --omit=dev --cache /root/.npm --prefix /tmp/lattice-deps \
  && mv /tmp/lattice-deps/node_modules src/lattice/node_modules && rm -rf /tmp/lattice-deps \
  && node -e 'console.log(require("module").createRequire("/app/src/lattice/cli.mjs").resolve("@quolu/lattice/bin/lattice.mjs"))'
# Seats reach the code graph through these two (E1 lattice, config/lattice-harness-entries.json): lattice-mcp is registered for every CLI, lattice-sensor-init indexes the member's own clone.
# The clients of the authentication module, on every seat's PATH (the module seals `grant` by its real path).
RUN ln -s /app/scripts/auth-mediation/auth /app/scripts/auth-mediation/auth-admin /app/scripts/auth-mediation/grant /usr/local/bin/
RUN ln -s /app/scripts/bellteam-clone-worktree.mjs /usr/local/bin/bellteam-clone-worktree
RUN chmod 0755 /app/src/kitetab-launcher.mjs && ln -s /app/src/kitetab-launcher.mjs /usr/local/bin/bellteam-kitetab
RUN ln -s /app/src/lattice/node_modules/@quolu/lattice/bin/lattice-mcp.mjs /usr/local/bin/lattice-mcp \
  && install -o root -g root -m 0755 scripts/lattice-sensor-init /usr/local/bin/lattice-sensor-init
# Bundled diagrams CLI (d1/d3, C3b): reuse @quolu/lattice, tree-sitter-wasms, web-tree-sitter, and xstate from /app in one layer (~67 MB net vs ~208 MB).
RUN npm ci --omit=dev --cache /root/.npm --prefix /app/diagrams \
  && rm -rf /app/diagrams/node_modules/@quolu/lattice /app/diagrams/node_modules/tree-sitter-wasms /app/diagrams/node_modules/web-tree-sitter /app/diagrams/node_modules/xstate \
  && ln -s /app/src/lattice/node_modules/@quolu/lattice /app/diagrams/node_modules/@quolu/lattice \
  && ln -s /app/src/lattice/node_modules/tree-sitter-wasms /app/diagrams/node_modules/tree-sitter-wasms \
  && ln -s /app/src/lattice/node_modules/web-tree-sitter /app/diagrams/node_modules/web-tree-sitter \
  && ln -s /app/node_modules/xstate /app/diagrams/node_modules/xstate \
  && chmod 0755 /app/diagrams/bin/diagrams.mjs \
  && ln -s /app/diagrams/bin/diagrams.mjs /usr/local/bin/diagrams
# Seat ssh defaults (docs/architecture/modules/distribution/README.md, Seat-container SSH client timeouts).
RUN install -D -o root -g root -m 0644 config/ssh/90-bellteam-timeout.conf /etc/ssh/ssh_config.d/90-bellteam-timeout.conf
RUN install -o root -g root -m 0755 scripts/cursor-update-entrypoint.sh /usr/local/bin/bellteam-update-cursor \
  && install -o root -g root -m 0755 scripts/bellteam-console.mjs /usr/local/bin/bellteam-console
RUN /usr/sbin/groupadd -g 1001 bellteam-server \
  && /usr/sbin/useradd -u 1001 -g 1001 -d /run/bellteam-server -M -s /usr/sbin/nologin bellteam-server \
  && mkdir -p /usr/local/libexec \
  && cc -O2 -Wall -Wextra -Werror scripts/seat-exec.c -o /usr/local/libexec/bellteam-seat-exec \
  && cc -O2 -Wall -Wextra -Werror scripts/server-start.c -o /usr/local/libexec/bellteam-server-start \
  && cc -O2 -Wall -Wextra -Werror scripts/notifications-start.c -o /usr/local/libexec/bellteam-notifications-start \
  && cc -O2 -Wall -Wextra -Werror scripts/members-start.c -o /usr/local/libexec/bellteam-members-start \
  && cc -O2 -Wall -Wextra -Werror scripts/usage-start.c -o /usr/local/libexec/bellteam-usage-start \
  && cc -O2 -Wall -Wextra -Werror scripts/diagnostics-start.c -o /usr/local/libexec/bellteam-diagnostics-start \
  && cc -O2 -Wall -Wextra -Werror scripts/conversation-start.c -o /usr/local/libexec/bellteam-conversation-start \
  && cc -O2 -Wall -Wextra -Werror scripts/work-graph-start.c -o /usr/local/libexec/bellteam-work-graph-start \
  && cc -O2 -Wall -Wextra -Werror scripts/diagram-view-start.c -o /usr/local/libexec/bellteam-diagram-view-start \
  && cc -O2 -Wall -Wextra -Werror scripts/lattice-start.c -o /usr/local/libexec/bellteam-lattice-start \
  && cc -O2 -Wall -Wextra -Werror scripts/approval-box-extension-start.c -o /usr/local/libexec/bellteam-approval-box-extension-start \
  && cc -O2 -Wall -Wextra -Werror scripts/auth-mediation-start.c -o /usr/local/libexec/bellteam-auth-mediation-start \
  && cc -O2 -Wall -Wextra -Werror scripts/seat-clones-start.c -o /usr/local/libexec/bellteam-seat-clones-start \
  && chown root:root /usr/local/libexec/bellteam-notifications-start /usr/local/libexec/bellteam-members-start /usr/local/libexec/bellteam-usage-start /usr/local/libexec/bellteam-diagnostics-start /usr/local/libexec/bellteam-conversation-start /usr/local/libexec/bellteam-work-graph-start /usr/local/libexec/bellteam-diagram-view-start /usr/local/libexec/bellteam-lattice-start /usr/local/libexec/bellteam-approval-box-extension-start /usr/local/libexec/bellteam-auth-mediation-start /usr/local/libexec/bellteam-seat-clones-start \
  && chmod 0755 /usr/local/libexec/bellteam-notifications-start /usr/local/libexec/bellteam-members-start /usr/local/libexec/bellteam-usage-start /usr/local/libexec/bellteam-diagnostics-start /usr/local/libexec/bellteam-conversation-start /usr/local/libexec/bellteam-work-graph-start /usr/local/libexec/bellteam-diagram-view-start /usr/local/libexec/bellteam-lattice-start /usr/local/libexec/bellteam-approval-box-extension-start /usr/local/libexec/bellteam-auth-mediation-start /usr/local/libexec/bellteam-seat-clones-start \
  && chown root:root /usr/local/libexec/bellteam-seat-exec /usr/local/libexec/bellteam-server-start \
  && chmod 0755 /usr/local/libexec/bellteam-seat-exec /usr/local/libexec/bellteam-server-start \
  && printf 'bellteam-server ALL=(root) NOPASSWD: /usr/local/libexec/bellteam-seat-exec -- *\n' > /etc/sudoers.d/bellteam-server \
  && chmod 0440 /etc/sudoers.d/bellteam-server \
  && chown -R root:root /app
# Google Drive client secret for data retention (data-retention.md "Destinations"), given by the release build and kept out of git.
# Only the server user reads it. A build without it leaves the file empty, and Drive is not offered.
RUN --mount=type=secret,id=drive_client_secret \
  mkdir -p /usr/local/share/bellteam && { cat /run/secrets/drive_client_secret 2>/dev/null || true; } > /usr/local/share/bellteam/google-drive-client-secret \
  && chown 1001:1001 /usr/local/share/bellteam/google-drive-client-secret && chmod 0400 /usr/local/share/bellteam/google-drive-client-secret


USER bellteam-server
ENV HOME=/run/bellteam-server \
  BELLTEAM_HOME=/home/bell \
  PATH=/usr/local/bin:/usr/bin:/bin \
  BELLTEAM_ROOT=/srv/bellteam \
  THROUGHLINE_HOME=/srv/bellteam/shared/throughline \
  BELLTEAM_BOTS_CONFIG=/app/config/bots.json \
  RTK_TELEMETRY_DISABLED=1 \
  RTK_SUPPRESS_HOOK_WARNING=1 \
  TERM=xterm-256color

ENTRYPOINT ["/usr/local/libexec/bellteam-server-start"]
CMD []
