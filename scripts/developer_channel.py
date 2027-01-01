#!/usr/bin/env python3
"""Developer channel (candidate): which parts main changed since the newest candidate catalog, and the next catalog.

    developer_channel.py changed             print the components to build, as a JSON list
    developer_channel.py compose ARTIFACTS   publish the built module archives and write config/update-catalog.json
"""
import copy
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import time

from module_artifact_package import source_paths
from update_catalog import REPOSITORY, WORKFLOW, publication_candidates, require, strict_json

ROOT = Path(__file__).resolve().parents[1]
DOWNLOAD = f'https://github.com/{REPOSITORY}/releases/download/'
PLAIN = '内部の改良です。'
# The live terms promise this first line on every release's Body notes until this date (JST).
NOTICE, NOTICE_UNTIL = '古いデータは', '2027-01-31'


def run(*args):
    return subprocess.check_output(args, cwd=ROOT, text=True)


def input_paths(component):
    """Every repository path whose change changes the component's artifact."""
    if component == 'container':
        return json.loads(run('node', 'scripts/package-server.mjs', '--paths'))
    paths = source_paths(component)
    if component in ('web-gateway', 'notifications', 'members', 'usage'):
        paths.append('distribution/server/distribution-profile.mjs')
    if component == 'lattice':
        paths += ['distribution/lattice/package.json', 'distribution/lattice/package-lock.json']
    return paths


def rows_of(catalog, component):
    return [row for row in catalog['releases'] if row['componentId'] == component]


def changed(catalog, head='HEAD'):
    """Compared with what the catalog offers, not with the last push, so skipped or failed merges are picked up."""
    found = []
    for component in dict.fromkeys(row['componentId'] for row in catalog['releases']):
        paths = input_paths(component)
        if any(run('git', 'diff', '--name-only', row['sourceCommit'], head, '--', *paths).strip()
               for row in rows_of(catalog, component)):
            found.append(component)
    return found


def release_catalog(tag):
    """A published catalog, accepted only with this repository's publisher signature: its rows are signed again."""
    with tempfile.TemporaryDirectory() as directory:
        run('gh', 'release', 'download', tag, '--repo', REPOSITORY, '--dir', directory,
            '--pattern', 'catalog.json', '--pattern', 'catalog.json.sigstore.json')
        raw = Path(directory) / 'catalog.json'
        run('gh', 'attestation', 'verify', str(raw), '--repo', REPOSITORY, '--signer-workflow', WORKFLOW,
            '--source-ref', 'refs/heads/main', '--deny-self-hosted-runners', '--bundle', str(raw) + '.sigstore.json',
            '--custom-trusted-root', 'config/web-gateway-trusted-root.jsonl')
        return strict_json(raw.read_bytes())


def newest_candidate():
    records = json.loads(run('gh', 'api', f'repos/{REPOSITORY}/releases?per_page=100'))
    found = publication_candidates(records, 'candidate')
    require(found, 'DEVELOPER_BASE_CATALOG_MISSING')
    return release_catalog(found[0]['tag'])


def changes(component, base, public, notes, today):
    """User-facing lines for everything since the public (Latest) version."""
    kept = base['changes'] if public is None or base['versionId'] != public['versionId'] else []
    lines = list(dict.fromkeys(line for line in [*notes, *kept] if line != PLAIN and not line.startswith(NOTICE)))
    lines = lines or [PLAIN]
    if component == 'container' and today <= NOTICE_UNTIL:
        lines = [line for line in base['changes'] if line.startswith(NOTICE)][:1] + lines
    return lines[:16]


def commit_notes(component, since, head):
    """Release-Note trailers of the commits that touched the component."""
    text = run('git', 'log', '--format=%(trailers:key=Release-Note,valueonly)', f'{since}..{head}', '--', *input_paths(component))
    return [line.strip() for line in text.splitlines() if line.strip()]


def module_row(old, source, archive, tag):
    """The row of one built archive; ABI and state come from the archive's own manifest."""
    raw, bundle = archive.read_bytes(), Path(str(archive) + '.sigstore.json').read_bytes()
    with tarfile.open(archive, 'r:gz') as stream:
        runtime = json.load(stream.extractfile('manifest.json'))['runtime']
    row = copy.deepcopy(old)
    url = DOWNLOAD + tag + '/' + archive.name
    row.update(sourceCommit=source, versionId=hashlib.sha256(raw).hexdigest())
    row['compatibility'].update({key: value for key, value in runtime.items() if key in row['compatibility']})
    row['artifact'] = dict(kind='archive', signerCommit=source,
        archive=dict(url=url, bytes=len(raw), sha256=row['versionId']),
        bundle=dict(url=url + '.sigstore.json', bytes=len(bundle), sha256=hashlib.sha256(bundle).hexdigest()))
    return row


def image_row(old, source, digest):
    row = copy.deepcopy(old)
    row.update(sourceCommit=source, versionId=digest,
               artifact=dict(kind='oci-index', reference='ghcr.io/kitepon/bellteam-server@' + digest))
    return row


def built_archive(artifacts, component, arch, source):
    """From the latest attempt of the component's own workflow (artifact <component>-<arch>-<attempt>)."""
    found = sorted(artifacts.glob(f'{component}-{arch}-[0-9]*'), key=lambda path: int(path.name.rsplit('-', 1)[1]))
    require(found, 'DEVELOPER_ARTIFACT_MISSING')
    return found[-1] / f'{component}-{source}-linux-{arch}.tar.gz'


def next_catalog(base, public, built, source, row_for, notes_for, now):
    """Only the built components' rows move. public is the Latest catalog."""
    today = now.astimezone(timezone(timedelta(hours=9))).date().isoformat()
    rows = []
    for old in base['releases']:
        component = old['componentId']
        if component not in built:
            rows.append(old)
            continue
        row = row_for(old)
        released = next((item for item in rows_of(public, component) if item['platform'] == old['platform']), None)
        row['changes'] = changes(component, old, released, notes_for(component, old['sourceCommit'], source), today)
        rows.append(row)
    return dict(base, releases=rows)


def dated(catalog, now):
    return dict(catalog, publishedAt=now.strftime('%Y-%m-%dT%H:%M:%SZ'),
                expiresAt=(now + timedelta(days=7)).strftime('%Y-%m-%dT%H:%M:%SZ'))


def hold(base, built, source):
    """The image carries the modules' file lists: a module packaged with changed lists needs an image that has them,
    so without a new Body those merges' modules wait for the next merge, which builds both again."""
    old = rows_of(base, 'container')[0]['sourceCommit']
    return 'container' not in built and bool(run('git', 'diff', '--name-only', old, source, '--', 'scripts/web_gateway_artifact.py').strip())


def compose(artifacts):
    source = os.environ['SOURCE']
    # A part whose build failed keeps its current row; the next merge builds it again.
    built = [name for name, job in json.loads(os.environ['BUILT']).items() if name != 'plan' and job['result'] == 'success']
    require(built, 'DEVELOPER_NOTHING_BUILT')
    base = newest_candidate()
    require(not hold(base, built, source), 'DEVELOPER_MODULES_NEED_NEW_BODY')
    public = release_catalog(run('gh', 'api', f'repos/{REPOSITORY}/releases/latest', '--jq', '.tag_name').strip())
    tag = datetime.now(timezone.utc).strftime('updates-%Y%m%dT%H%M%SZ')
    assets = []

    def row_for(old):
        component, arch = old['componentId'], old['platform']['arch']
        if component == 'container':
            return image_row(old, source, os.environ['IMAGE_DIGEST'])
        archive = built_archive(artifacts, component, arch, source)
        assets.extend([str(archive), str(archive) + '.sigstore.json'])
        return module_row(old, source, archive, tag)

    catalog = next_catalog(base, public, built, source, row_for, commit_notes, datetime.now(timezone.utc))
    if assets:
        run('gh', 'release', 'create', tag, *assets, '--repo', REPOSITORY, '--target', source, '--latest=false',
            '--title', 'BellTeam developer modules ' + tag, '--notes', 'Signed module archives built from main.')
        time.sleep(1)  # the catalog's own tag comes from publishedAt and must differ
    text = json.dumps(dated(catalog, datetime.now(timezone.utc)), ensure_ascii=False, indent=2)
    (ROOT / 'config/update-catalog.json').write_text(text + '\n', encoding='utf-8')


if __name__ == '__main__':
    if sys.argv[1:] == ['changed']:
        print(json.dumps(changed(newest_candidate()), separators=(',', ':')))
    else:
        require(len(sys.argv) == 3 and sys.argv[1] == 'compose', 'DEVELOPER_ARGUMENTS_INVALID')
        compose(Path(sys.argv[2]).resolve())
