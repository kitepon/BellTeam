# Production first, customers after

Status: design, for Eternity's audit. Chart: bellteam/production-before-public-20270101.
Flow drawing: view `distribution_promote_catalog` in [module.c4](module.c4).

## Goal

Production takes a new version that customers are not offered. At most once a day a version that production ran and Centi checked goes to customers, and that version may be older than the newest candidate. Promotion is started by hand.

## Production reads the candidate channel

`distribution/internal/compose.overlay.yaml` sets `BELLTEAM_UPDATE_CHANNEL: candidate` on the `bellteam` service. The module installer copies it (update-catalog.md, "Candidate channel"). The Body still goes in by digest through `scripts/deploy.sh`. Customers keep the default `stable`. The channel also offers production versions before their test; the swap driver installs only tested digests (coordinator ruling).

## Promotion: flip the tested release, sign nothing again

Input: `promote_tag`, the `updates-YYYYMMDDTHHMMSSZ` tag of the tested candidate release. A new optional input of `publish-update-catalog.yml`; without it the workflow behaves as today. This is a public contract change.

A candidate release already holds the signed `catalog.json`, `runtime-catalog.json` and their bundles, and its module rows point at formal module releases. Promotion publishes exactly those bytes:

1. Read the release `promote_tag`. Download its four assets. Verify both signatures as the publisher does today.
2. Stop if the tag is older than the tag of the current Latest. Protected: customers' updaters refuse an older catalog than the one they accepted (`HOST_UPDATE_CATALOG_ROLLBACK`), so publishing it would leave Latest pointing at a catalog they cannot take.
3. Point the image tags `latest` and `preview` at the container digest of that catalog (the code of `promote-server-image.mjs`, stage `stable`, no rebuild; it needs the source commit of the row and the acceptance record, so the workflow also takes the `result` input of `promote-server-image.yml`).
4. Run the preflight of `check-update-catalog-publication.py` on the downloaded catalog file, not on `config/update-catalog.json`, in stable mode.
5. `gh release edit <tag> --prerelease=false --latest`, then the existing read-back of `releases/latest/download`.

`config/update-catalog.json` on main is not read or written, so a newer candidate on main is not touched. There is no prerelease to delete and no second release with the same tag.

## Why no newer candidate is hidden

Both channels take the newest tag. Promotion keeps the tag, so a newer candidate stays newer than the promoted release and production keeps reading it. A direct stable publication with a new `publishedAt` would hide older candidates; after this change it is used only for an emergency release.

## What the next candidate must be built on

The next candidate takes its unchanged module rows from `config/update-catalog.json` on main (the newest candidate), not from the current Latest: Latest may be older, and basing on it would bring back old module versions. Its `changes` texts cover everything since the current Latest, because customers may skip candidates and the promoted bytes cannot be edited.

## Failure and repeat

| Stops after | What is left | Repeat |
| --- | --- | --- |
| step 1 or 2 | nothing changed | same input |
| step 3 | image `latest` is the tested digest, the catalog offers the old one; new installs from the image tag get the tested Body | same input: retagging the same digest changes nothing |
| step 5, before read-back | released | same input: an already formal Latest release passes step 2 (equal tag) and step 5 changes nothing |

The catalog expires 7 days after `publishedAt`. An expired candidate cannot be promoted; publish a new candidate.

## Who else reads the `candidate` image tag

Only `check-update-catalog-publication.py` in prerelease mode (the candidate publication). Promotion does not use it.

## REST quota (60/h per IP)

Production on the candidate channel reads the release list through the unauthenticated REST API instead of the Latest redirect (update-catalog.md, (b) and "Candidate channel"). Not measured on production's address. If checks are refused, the recorded upgrade is a fixed candidate pointer asset; it is not part of this design.

## Centi's check

Centi checks the day's final form while it is the newest candidate: install, and update from the current Latest. A test install on the candidate channel cannot plan an older candidate after a newer one is published. A newer candidate published after the check does not block promoting the checked one.

## Back to the stable channel

Remove the line from the overlay and recreate the containers. Until Latest reaches the catalog production holds, production's updater refuses the older Latest (`HOST_UPDATE_CATALOG_ROLLBACK`) and keeps what it runs; promoting the version production runs ends that.

## Not in scope

What counts as a clear problem and who judges it; the content of Centi's tests.

## Files for the code step

`distribution/internal/compose.overlay.yaml`, `.github/workflows/publish-update-catalog.yml`, `scripts/check-update-catalog-publication.py` (catalog path argument), `docs/deploy-commercial.md`, `test/update-catalog.test.py`.
