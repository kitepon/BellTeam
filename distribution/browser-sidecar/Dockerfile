FROM node:current-trixie-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
     ca-certificates chromium xvfb dbus-x11 fonts-noto-cjk procps \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd -g 1002 bellteam-browser \
  && useradd -u 1002 -g 1002 -m -d /home/browser -s /usr/sbin/nologin bellteam-browser

WORKDIR /app
COPY distribution/browser-sidecar/launcher.mjs /app/launcher.mjs
RUN chown -R root:root /app && chmod 0755 /app/launcher.mjs

USER bellteam-browser
ENV HOME=/home/browser \
    BELLTEAM_BROWSER_PROFILES=/srv/bellteam/state/browser-profiles \
    BELLTEAM_BROWSER_SOCKET=/run/bellteam-browser/sidecar.sock

ENTRYPOINT ["node", "/app/launcher.mjs"]
