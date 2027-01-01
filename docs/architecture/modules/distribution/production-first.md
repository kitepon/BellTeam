# Developer mode, and the daily promotion

Chart: bellteam/production-before-public-20270101. Flow drawings: views `distribution_developer_mode` and `distribution_promote_catalog` in [module.c4](module.c4).

## Decisions (Owner, through Bell, 2027-01-01)

1. The developer repository is the existing candidate channel (prerelease catalogs). No new repository or mechanism.
2. Every version merged to main that builds appears there at once, with no test, approval or waiting time. A module goes alone. Offering untested versions is what developer mode means.
3. One switch in the settings, default off, any install. On: the newest developer version is offered as an update. One line of explanation; no confirmation dialog, stacked warnings, version pinning or automatic rollback.
4. Switching recreates no container: the Body keeps the setting, and the two host services take the channel at each catalog check. `BELLTEAM_UPDATE_CHANNEL` stays only as the default.
5. The test of K-FA43RW is before the Owner's server is swapped, not before a version appears.
6. Promotion once a day by a named tag, Body and module rows together.

An automatic build on each main merge and the order of audit and code wait for the Owner (o1-owner-two-rules).

## The setting

- Owner module: `integration` (the update center, `/api/updates`), which already asks both host services to check the catalog.
- Shown: in the apps' update screen (Princess builds it). It can be switched by the API before an app release.
- The Body sends the channel with each `checkCatalog` request; the host service keeps the last one it was sent and uses it for its own timer and after a restart. Never sent: the default from the environment.
- Switched off, the install reads the stable channel and keeps what it runs: an older stable catalog is refused (`HOST_UPDATE_CATALOG_ROLLBACK`) until stable passes it.

## A module goes alone

The developer catalog is the newest candidate catalog with one row replaced, composed and signed by `publish-update-catalog.yml`. No catalog pull request waits for other modules.

## Promotion

Input `promote_tag`: the candidate release that was run and checked. It may be older than the newest one. The signed assets are published unchanged:

1. Download and verify the four assets of the release. Stop if its tag is older than the current Latest (customers' updaters would refuse it).
2. Point the image tags `latest` and `preview` at its container digest.
3. Run the publication preflight on the downloaded catalog in stable mode.
4. `gh release edit <tag> --prerelease=false --latest`, and read Latest back.

Newer candidates keep newer tags, so none is hidden. A stop at any step is repeated with the same input. A catalog expires 7 days after `publishedAt`. The next candidate takes its unchanged rows from the newest candidate, not from Latest, and its `changes` cover everything since Latest.
