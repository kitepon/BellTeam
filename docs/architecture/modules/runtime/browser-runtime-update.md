# Browser runtime as an Update Center component (design m3, Molly 2026-12-19 JST)

Status: **design, not implemented**. The Update Center / container-updater side of the managed browser runtime. It confirms (and corrects in three places, marked **Correction**) Ink's design d1 in [browser README, Managed browser runtime](../browser/README.md) (branch ink/browser-managed-r2 @ dbeced8f), which settles Eternity's audit BR-01..06 and Trony's ruling BR-06. Phase 1 = restart only; the target digest stays the Body pin (t2s). Phase 2 (a catalog row that owns the digest) is described last and is not part of the current train.

## Facts (primary, main ae1a684a)

| Fact | Evidence |
| --- | --- |
| A Body swap already moves the sidecar to the digest the new Body image pins, and the host marks the Body row unconverged while the installed service differs from the pin. | [container-update-bundled.md](container-update-bundled.md) "Browser sidecar moves with the Body swap" (t2s); `sidecar_pin`, `apply_sidecar`, `sidecar_converged` in scripts/container-update-host.py |
| The catalog component set is closed and every row uses an exact field list; the host adapter plans only `componentId === 'container'`. | scripts/update_catalog.py `CATALOG_COMPONENTS`; src/update-host-adapter.mjs |
| `bellteam.updates.v1` has closed enums: job `kind` is `container`, `module` or `runtime`; plan `action` is `update` or `rollback`; 43 locale files carry the texts. Job kind `runtime` is the retired npm path and is not a precedent. | src/update-center-contract.mjs lines 15, 49, 72; src/update-messages/*.json; [runtime-updates.md](runtime-updates.md) |
| The container-updater is a closed NDJSON operation set; its worker is a separate container with a fixed image, entry and original UUID. | [container-update-bundled.md](container-update-bundled.md) |

## Boundaries (function diagram)

```mermaid
flowchart LR
  Starter[Owner on the update screen, or coordinator after Owner Approval Box approval] --> API[/api/updates plan and start: action restart on browser-runtime]
  API --> Adm[admitJob: kind companion, moduleId browser-runtime]
  Adm --> Hold[Body hold and drain: Kiro lease 180 s, Body-local]
  Hold --> CU[container-updater: closed operation restart_companion, service bellteam-browser]
  CU --> Svc[bellteam-browser recreated at the running Body pin, profiles volume kept]
  Svc --> Probe[Body probe: /healthz and /v1/status build.imageDigest equals the pin]
  Probe --> Ledger[job ready or failed in the job ledger, hold released]
  Pin[running Body image: scripts/browser-sidecar-service.json] --> CU
  Pin --> Row[inventory row browser-runtime: installed digest, pin, converged, actionRequired]
  Status[/v1/status via browser monitor] --> Row
  Swap[Body swap job, t2s] --> Svc
```

| Owner | Part |
| --- | --- |
| Molly | `bellteam.updates.v1` enums and 43 locale texts, host operation `restart_companion`, job record kind, compose default, publish workflow in the release train (this file) |
| Epinel | adoption into main; bundled-updater model ([container-update-bundled.md](container-update-bundled.md)) |
| Ink | `/v1/status`, runtime monitor, drain request, status port, browser README |
| Kiro | in-process hold lease of 180 s released by the parent at job end |
| Apple, Windows, Linux/Android owners | the row and the `restart` button, only while `actionRequired` |

## Confirmation of Ink's points

**(1) Contract `bellteam.updates.v1`: confirmed, with one addition.** Add component `browser-runtime`, job/component kind `companion`, plan action `restart` (next to `update|rollback`), and the 43 locale texts. **Correction 1:** `companion` must also enter the **job ledger** record enum (`kind` in [update-jobs.md](update-jobs.md): today `container|module|runtime`; `moduleId` today container / module ID / runtime IDs), with `moduleId:"browser-runtime"`, and `latestJob.kind`. Reusing `kind:"container"` would make readers treat the job as a Body swap. Row fields: installed digest (the host's normal file), pin of the running Body, `converged`, `actionRequired`; the button shows only while `actionRequired`.

**(2) Host operation: confirmed, with the target corrected.** New closed container-updater operation `restart_companion`: replace the exact compose service `bellteam-browser` (no free service, image, path, env or Docker argument), keep the `browser-profiles` volume and the stored `mem_limit`/`shm_size`. **Correction 2:** the target is **the running Body's pin**, not "the installed pin". If the installed image already equals the pin, it is a plain force-recreate (`downloading` and `verifying` are no-ops). If the installed image differs (an unconverged host), the same operation pulls the pin by digest and recreates at it, so one operator action also restores `converged`. `ready` = new container healthy, `/healthz` ok and `/v1/status` `build.imageDigest` equal to the pin. A failed pull or verify leaves the running container untouched; a failed swap recreates the previous definition from the saved normal file (the existing recover path, no new rollback feature).

**(3) Compose: confirmed.** The sidecar service `bellteam-browser` and the volume `browser-profiles` are in the default compose and created at install. **Correction 3:** an existing install whose `normal.json` has no `bellteam-browser` service does not gain it from a Body swap or a restart job (t2s: "no service, unchanged"); it gets it by re-running the installer. For such installs the component is `Absent`: no row action, a plan for it is refused `UPDATE_COMPONENT_NOT_INSTALLED`.

**(4) Hold lease 180 s: confirmed.** Job budget: `swapping` deadline 120 s (recreate and health) plus the 30 s ready probe, so 150 s < the 180 s lease. At the deadline the job fails and the parent releases the hold, so Kiro's lease never outlives the job. During a Body swap that also moves the sidecar the existing Body hold covers it.

**Starters (Trony BR-06, 2026-12-19).** The Owner from the update screen; or a coordinator through the same /api/updates operation only after an Owner Approval Box approval, like a Body restart. No docker restart, no extra token, no coordinator bypass. Automatic recovery L1-L3 needs no approval and is always shown in status.

## State x trigger (host and job side)

| Situation | Trigger | Result |
| --- | --- | --- |
| Service absent in normal | plan or start for `browser-runtime` | refused `UPDATE_COMPONENT_NOT_INSTALLED`; no job; Body unaffected |
| Installed equals pin, not `actionRequired` | plan | accepted (Owner or an Owner-approved coordinator may want a clean runtime); the apps just do not show the button |
| `actionRequired` (Degraded 10 min, or Unreachable) and installed equals pin | start restart | `queued`, hold, `downloading` and `verifying` no-ops, `swapping` force-recreate, probe, `ready`; hold released; sessions ended (drained first) |
| Installed differs from the pin (unconverged) | start restart | as above plus pull of the pin by digest; `converged` true after `ready` |
| Pull or verify fails | before `swapping` | `failed` with `HOST_UPDATE_SIDECAR_UNAVAILABLE`; running container untouched; hold released |
| Recreate or health fails | `swapping` | `failed`; previous definition recreated from the saved normal file; hold released; no automatic retry |
| 150 s elapse before `ready` | job deadline | `failed` with a fixed timeout code; hold released |
| A Body job or another restart is active | start | refused with the existing conflicting-job result |
| Updater restarts mid-job | recovery | the stored job record decides: unclaimed queued fails, claimed is observed to its result, as for the Body |

## Verification the implementation train must show (not run here)

Contract and 43 locale files accept `restart`/`companion` and reject unknown values; the planner accepts `restart` for `browser-runtime` whenever the service is installed (`actionRequired`, owned by the runtime monitor, only decides when the apps show the button); `restart_companion` touches only `bellteam-browser` and keeps `browser-profiles`; converge case ends with `converged` true; failed pull leaves the container; hold released on every end; Centi's rabbit run: real restart job `ready`, `/v1/status` digest equals the pin, Body `StartedAt` unchanged.

## Audit findings BR-01..06 and where this file settles them

| Finding | Settled by |
| --- | --- |
| BR-01 dual pin / t2s conflict | Phase 1 keeps t2s as the single digest source; restart targets the running Body pin; a catalog row only in phase 2, where t2s's pin read is removed in the same change |
| BR-02 contract, surfaces, SSE | `bellteam.updates.v1`: component `browser-runtime`, kind `companion`, new plan action `restart` (not a same-digest `update`), 43 locale texts (i02); the row and button are in the four native apps (Apple, Windows, Linux/Android), button only while `actionRequired` even when everything else is up to date; the `browser` topic needs `knownTopics` in src/http-events.mjs (conversation, N102) |
| BR-03 launcher probe, L3 blast radius | Ink (launcher); not in this file |
| BR-04 drain and hold | Kiro's in-process hold, lease 180 s released by the parent at job end; the job budget (150 s) stays inside it; the browser refuses new work with `BROWSER_RUNTIME_UPDATING` only after the hold, so execution requeues instead of recording a delivery failure |
| BR-05 compose and Absent | default compose creates `bellteam-browser` at install; an existing install without the service stays `Absent` until the installer is re-run (no Body swap adds it); `Absent` also when `BELLTEAM_BROWSER_SIDECAR` is unset |
| BR-06 who starts | Owner on the update screen, or a coordinator through the same /api/updates operation after an Owner Approval Box approval (`confirmContainerRestart` rule); no docker restart, no token, no bypass |

## Phase 2 (not now): a catalog row owns the digest

Only if the Owner wants runtime releases independent of Body releases: one new `componentId` `browser-runtime` (two rows amd64/arm64, `versionId` = OCI index digest, `artifact` `{kind:"oci-index", reference:"ghcr.io/kitepon/bellteam-browser@"+versionId}`, validator prefix check like the container row, added to `CATALOG_COMPONENTS`), an `update` action next to `restart`, and t2s's pin read removed in the same change so two digest owners never coexist (BR-01).
