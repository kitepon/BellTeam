# Disk bound of the profile volume

Owner: Ink (`bot-16925e6c`), module `browser`. Code: `distribution/browser-sidecar/` (`launcher.mjs`, `runtime.mjs`, `slot.machine.json`; sidecar image only). Tests: `sc-prune`, `sc-disk-cache-flag` in `test/browser-sidecar-launcher.test.mjs`.

Goal: the `browser-profiles` volume stays bounded for years, without losing a login or closing a running session, and with no manual restart.

## Measured (main-server, 2027-01-02, read-only, 54 profile slots)

| What | Size |
| --- | --- |
| Whole volume | 14.6 GiB |
| HTTP cache, `<slot>/Default/Cache` | 4.7 GiB |
| Code cache, `<slot>/Default/Code Cache` | 4.5 GiB |
| Component downloads, `<slot>/component_crx_cache`, `WasmTtsEngine`, `OnDeviceHeadSuggestModel` | about 3.7 GiB |
| Everything else (cookies, storage, history, certificate lists) | about 1.7 GiB |

The HTTP cache is one third of the volume, not nine tenths, so a cap on it alone does not bound the volume.

## Two mechanisms

1. **Cap of a running Chromium.** The launcher starts every slot with `--disk-cache-size=209715200` (200 MiB). In Chromium 156 this one value (pref `disk_cache_size`) limits the HTTP cache and also the code cache, per kind (JavaScript, WebAssembly); without it each is sized from the free disk. Sources: `chrome_command_line_pref_store.cc`, `profile_network_context_service.cc`, `ChromeContentBrowserClient::GetGeneratedCodeCacheSettings`, `generated_code_cache_context.cc`.
2. **Budget of the stopped slots.** The cap alone grows with the number of slots (one per Bot, never removed). At launcher start and then every hour, the launcher adds up the rebuildable directories of the stopped slots. Above 4 GiB it removes them from the slot used longest ago, then the next, until the sum is within 4 GiB. Last use is the modification time of the slot directory; a removal puts it back. Symlinks are never followed (slot, `Default`, listed directory or anything inside).

Rebuildable directories, a fixed list: `Default/Cache`, `Default/Code Cache`, `component_crx_cache`, `WasmTtsEngine`, `OnDeviceHeadSuggestModel`. Nothing else is ever removed. Cookies, `Local Storage`, `IndexedDB`, `Service Worker`, history and `CertificateRevocation` (the revoked-certificate list) stay. A removed directory is filled again by Chromium when the slot next runs; the cost is one slower first load.

## Pruning and the slot machine

Only a slot whose machine (`slot.machine.json`) is `absent`, and that is not starting, releasing or stuck, is pruned: removing files under a running Chromium corrupts its profile. The machine holds the state `pruning`: `PRUNE` enters it from `absent`, `PRUNED` returns to `absent` whether the removal worked or not. An `ensure` that arrives meanwhile waits for the removal to end and then starts the slot, as it already waits for a releasing Chromium. A `release` of a pruning slot answers `released: false`. A failed removal is logged and tried again at the next pass. A launcher restart in the middle leaves a partly removed cache, which Chromium rebuilds.

No route, MCP tool, setting or status field changes.

## Rollout

The change lives in the sidecar image, so the Body release alone does not carry it. After the launcher is on `main`: run `publish-browser-sidecar.yml` (it builds from `main` only), then pin the new digest in `scripts/browser-sidecar-service.json` and the default in `distribution/server/compose.yaml` (module `runtime` and `distribution`, Molly). The production updater then recreates `bellteam-browser` with the Body swap; nobody restarts a container by hand. That recreation ends the open browser sessions once, as every sidecar update does; logins stay on the volume. The first pass of the new launcher brings the existing volume within the bound.

## Checks

- Launcher tests with the fake Chromium (`sc-prune`, `sc-disk-cache-flag`).
- Real Chromium (161, headless, 2027-01-02): with a 200 MiB cap and 400 MiB of scripts loaded, `Default/Cache` held 186 MiB; with a 20 MiB cap and 100 MiB loaded, the HTTP cache held 18 MiB and the code cache 4 MiB (97 and 100 MiB without the flag).
- After the swap: `du` of the volume, and a signed-in slot is still signed in after a pass.
