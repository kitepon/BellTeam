# Developer mode, and the daily promotion

Chart: bellteam/production-before-public-20270101. Flow drawings: views `distribution_developer_catalog` and `distribution_promote_catalog` in [module.c4](module.c4).

## Decisions (Owner, through Bell, 2027-01-01)

1. The developer repository is the existing candidate channel (prerelease catalogs). No new repository or mechanism.
2. Every version merged to main that builds appears there at once, with no test, approval or waiting time. A module goes alone. Offering untested versions is what that repository is for.
3. Two stages only: the Owner's server reads the developer repository, customers the production one. The product has no switch.
4. The test of K-FA43RW is before the Owner's server is swapped, not before a version appears.
5. Promotion once a day by a named tag, Body and module rows together.

The Owner allowed the automatic build on each main merge, for the developer repository only, and the audit on the written code (K-BYY29B). Operation: [deploy-commercial](../../../deploy-commercial.md).

## The Owner's server

`BELLTEAM_UPDATE_CHANNEL: candidate` on the `bellteam` service in `distribution/internal/compose.overlay.yaml`, the model only `scripts/deploy.sh` uses. A Body swap there passes it to both host updaters in the same recreate. The labs set their candidate channel as today.

## Naming the tested catalog

Every merge publishes a newer candidate, and an updater offers only the newest, so the tested rows would be replaced during test or swap. An updater can be told to take one release tag instead. It is the same read as promotion: that release's signed assets, verified before use.

| `checkCatalog` with | What the updater holds |
|---|---|
| `{tag}` | that release's catalog, even when a newer one was already accepted. The 15-minute timer, a service restart and a Body swap keep it (`catalog/named.json` in the updater's volume) |
| no tag | the name is released: the newest of its channel, as before (the update screen's recheck does this) |

The input is `POST /api/updates/catalog-check?tag=updates-YYYYMMDDTHHMMSSZ`; both stores (Body and module) get it. A store keeps its previous catalog when the named one cannot be read or verified, and reports `failed`.

Accepting an older named catalog drops the newer releases from the store, because a lookup refuses a store that holds a release newer than the accepted one. They are fetched again after the name is released.

A Body from before this input ignores the name, so swapping the Body to such a release releases it: swap the modules first.

## A module goes alone

`developer-channel.yml` builds, per main merge, each component whose packaged files differ from the commit of its row in the newest candidate catalog, and `publish-update-catalog.yml` replaces only those rows and signs. No catalog pull request waits. One run builds at a time and one catalog comes out of it, so parts of one merge appear together (a module waits for a Body built from the same merge, not for other merges' trains). A failed build keeps its row and is built again by the next merge; with no successful build nothing is published.

What counts as a component's files (`developer_channel.py`): a module with its own packaging list, that list; a module packaged with all of `src`, what its entry reaches by file name, plus data files no source names; the Body, its packaged paths less the `src` files only a child loads, so a file nobody can place builds the Body. A component without a row yet is added by hand.

## Promotion

`promote-update-catalog.yml`, started by hand with `promote_tag` (the candidate release that was run and checked; it may be older than the newest one) and `result` (where that check is recorded). The signed assets are published unchanged:

1. Download and verify the four assets of the release. Stop if its tag is older than the current Latest (customers' updaters would refuse it).
2. Point the image tags `latest` and `preview` at its container digest.
3. Run the publication preflight on the downloaded catalog in stable mode.
4. `gh release edit <tag> --prerelease=false --latest`, and read Latest back.

A tag is promoted only when every row (the Body digest and each module version) equals what the Owner's server runs, since a candidate inherits the rows of the newest one.

Newer candidates keep newer tags, so none is hidden. A stop at any step is repeated with the same input. A catalog expires 7 days after `publishedAt`. The next candidate takes its unchanged rows from the newest candidate, not from Latest, and its `changes` cover everything since Latest: the `Release-Note:` trailers of the commits, plus the lines of the newest candidate that Latest does not have yet.
