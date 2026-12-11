# Run host unit (assembly of the long-lived run container, 2026-12-07)

Owner: Molly (assembly, image, compose, swap behaviour). Behaviour and protocol: the auth-mediation module README, F25 (run host) and A15 (control socket), owner Rai. Spec ruling: Sakura 2026-12-07 (five invariants). Deploy gate: Owner Approval Box decision (chart auth-mediation / run-host-20261207, t5). Measurements behind this file: docs/run-host-assembly-20261207.md in Molly's project.

## What it is
A sibling compose service `run-host` next to `bellteam` (the Body), `module-installer` and `bellteam-browser`. Same image as the Body, entry `node /app/src/auth-mediation-runhost.mjs`, uid 1001. It runs only `run_survive` items (today: `run cloudflared`). A Body swap replaces the `bellteam` service only, so the run keeps going and the Cloudflare tunnel connector never leaves.

## Function diagram (where it sits)
```
host (compose project)
 +- bellteam        Body: supervisor, module children (auth-mediation child = policy, 1Password, audit), relay.py, seats   <- replaced by Body swaps
 +- run-host        NEW: node auth-mediation-runhost.mjs, uid 1001, read_only, cap_drop ALL                                  <- replaced only by its own unit update
 +- run-host-prepare (one-shot, exits): creates the two folders the run host mounts
 +- module-installer, bellteam-browser (existing)

 auth run NAME --> host.sock --> relay.py --> Body --> auth-mediation child --(control socket, hello v1)--> run-host --> cloudflared
                                   ^ stream socket runs/<uuid>.sock (made by relay.py) <--------- connected by run-host (frames 1..4)
```

## Data flow and mounts (state ownership)
| Path in the run host | Source (public install) | Mode | Why |
| --- | --- | --- | --- |
| /srv/bellteam/shared/tools | ./runtime/data/shared/tools | ro | the commands (cloudflared/bin, age/bin); the host runs only argv[0] under this folder. It also shows auth-mediation/runs/<uuid>.sock, the relay's one-shot stream sockets: the relay (uid 1000) creates that folder on its first run (not at start), so it is NOT a separate bind (a bind would fail on a fresh install); connecting to a unix socket works on a read-only mount |
| /srv/bellteam/shared/tools/auth-mediation/run-sockets | same folder in ./runtime/data | rw | service sockets of items with run_socket_dir (1777, reachable from the host OS) |
| /srv/bellteam/state/auth-mediation/run-state | server-state volume, subpath state/auth-mediation/run-state | rw | persistent per-item STATE_DIR (0700 uid 1001) |
| /srv/bellteam/state/auth-mediation/run-host-control | server-state volume, subpath state/auth-mediation/run-host-control | rw | control socket run-host.sock and spool ended.jsonl (0700 uid 1001); the Body sees the same folder through its existing state mount |
| /run/bellteam-server | tmpfs uid 1001 mode 0700 | rw | run folders, secret files, per-run ssh-agent: exist only in this container's memory |

Not mounted: policy.json and every other file of the auth-mediation state (the host never reads policy or 1Password), seats, the Body's other state.
The Body gets NO new mount and no new environment value: the updater's storage check (verify_model_mounts) reads only the `bellteam` service, so adding the run host does not make any App Update fail. The child reaches the control socket by its fixed path inside the state mount it already has.

## Contracts
- Network: the compose project's default bridge (NAT), like the browser sidecar but WITHOUT its egress guard. Origins of the tunnel (Nero, Cloudflare API, config v66): 192.168.1.2 ports 80, 8766, 8767, 18893, 18895, 47591 and 22 (ssh), plus the Cloudflare edge (7844/443) and api.cloudflare.com. No origin is the Body or localhost.
- Restart: `restart: unless-stopped`. Body swaps never touch it. It restarts only when its own definition or image changes (compose recreates it): that ends the survive runs once, like a Body swap used to. The image is the Body image at the time the unit was created; update it deliberately (pull, edit that service's image, `docker compose up -d run-host`).
- Protocol: `hello` version on every connection; on a mismatch only `stop` is served. A train that changes RUN_HOST_PROTOCOL swaps the run host FIRST, the Body second.
- A Body or install.sh re-run with a changed COMPOSE_FILE may recreate the run host (ends the runs): do not re-run install.sh on production for unrelated reasons.
- Failure: run host down = `auth run` of a survive item answers an error, no fallback into the Body.

## Production (not part of this file)
Production uses bind mounts from the host (developer overlay) in the updater model normal.json, not volume subpaths. The same service is added there by Tronie after the Owner approval (t5, t6), with the same targets and modes as the table, `./runtime/server-only/state-data/state/auth-mediation/{run-state,run-host-control}` as the two state sources (created before the first start), and a 2 s probe by Nero (t6).

The updater model has NO run-host service: the updater replaces only the `bellteam` service and module-installer, so a Body swap never recreates run-host and the model the updater writes (`.bellteam-compose.<random>/normal.json`, a temp dir that changes per update) does not list it. Where the production run-host model lives and how it is updated (Tronie, 2026-12-11, 174648Z, run host moved to `sha256:15590eb4`): copy the model of the running project, `.bellteam-compose.<dir>/normal.json`, to its own directory (`.bellteam-compose.runhost-174648/normal.json`), set the run-host image to the new digest ref `ghcr.io/kitepon/bellteam-server@sha256:<index>` there, then `docker compose -p bellteam -f <that normal.json> up -d --no-deps run-host`. The next unit update repeats this from the newest `.bellteam-compose.runhost-*` directory (copy to a new `runhost-<train>` directory, change the image, up). Result of that run: cloudflared back 8 s after the recreate and public hosts 200.

## Deploy order (production)
1. A train that carries #3670 (body + the auth-mediation module row: core.mjs, run.mjs, runhost-client.mjs are module payload) goes live first. It changes nothing by itself: run_survive is off by default and without a run host a survive item answers an error.
2. Then the run host unit is created from THAT body image (the run host runs /app/src/auth-mediation-runhost.mjs from its own image, so its image must contain it; the older Latest does not).
3. Then the item gets run_survive=1 (Sakura). The first start after that moves the connector once (one short drop), every later Body swap does not drop it.
A change of RUN_HOST_PROTOCOL reverses 1 and 2 for that train: run host first, Body second.

## Lab (public install)
`COMPOSE_FILE=compose.yaml:compose.run-host.yaml` then `sh install.sh`, after the Body has started once (the relay creates run-sockets and runs). Fixture and steps: integrations/run-host-lab-20261207/ in Molly's project (lab.sh: start, list, attach, stop through the control socket with probe.mjs, a Body restart and a run host restart between the steps, and a reach comparison of the tunnel origins). For the lab the body image is pinned with BELLTEAM_SERVER_IMAGE to a build that contains the run host.
