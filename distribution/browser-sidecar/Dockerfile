FROM node:current-trixie-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
     ca-certificates chromium xvfb dbus-x11 fonts-noto-cjk procps iptables util-linux \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd -g 1002 bellteam-browser \
  && useradd -u 1002 -g 1002 -m -d /home/browser -s /usr/sbin/nologin bellteam-browser \
  && install -d -o 1002 -g 1002 -m 0755 /run/bellteam-browser \
  && install -d -o 1002 -g 1002 -m 0700 /srv/bellteam/state/browser-profiles

WORKDIR /app
COPY distribution/browser-sidecar/launcher.mjs distribution/browser-sidecar/entrypoint.sh distribution/browser-sidecar/egress-check.mjs /app/
RUN chown -R root:root /app && chmod 0755 /app/launcher.mjs /app/entrypoint.sh

# Starts as root only to install the egress rules; entrypoint.sh drops to uid 1002 with no capabilities.
ENV HOME=/home/browser \
    BELLTEAM_BROWSER_PROFILES=/srv/bellteam/state/browser-profiles \
    BELLTEAM_BROWSER_SOCKET=/run/bellteam-browser/sidecar.sock
ENTRYPOINT ["/app/entrypoint.sh"]
