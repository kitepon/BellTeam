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
import posixpath
import re
import subprocess
import sys
import tarfile
import tempfile
import time

from module_artifact_package import source_paths
from update_catalog import CATALOG_COMPONENTS, REPOSITORY, WORKFLOW, publication_candidates, require, strict_json
from web_gateway_artifact import contract

ROOT = Path(__file__).resolve().parents[1]
DOWNLOAD = f'https://github.com/{REPOSITORY}/releases/download/'
PLAIN = '内部の改良です。'
# The live terms promise this first line on every release's Body notes until this date (JST).
NOTICE, NOTICE_UNTIL = '古いデータは', '2027-01-31'


def run(*args):
    return subprocess.check_output(args, cwd=ROOT, text=True)


# A quoted file name in source: static and dynamic imports, new URL(), spawned paths.
NAMED = re.compile(r"""['"`/]((?:\.{0,2}/)*[\w./-]+\.(?:mjs|cjs|json))['"`]""")
# The child modules' file lists themselves; a name in them is not the Body loading that file.
FILE_LISTS = {'scripts/module_artifact_package.py', 'scripts/web_gateway_artifact.py'}


def tracked(*paths):
    return subprocess.check_output(['git', 'ls-files', '-z', '--', *paths], cwd=ROOT, text=True).split('\0')[:-1]


def closure(roots, source):
    """roots and every file of source they name, transitively."""
    seen, todo = set(), list(roots)
    while todo:
        name = todo.pop()
        if name in seen:
            continue
        seen.add(name)
        for found in NAMED.findall((ROOT / name).read_text(errors='ignore')):
            for target in (posixpath.normpath(posixpath.join(posixpath.dirname(name), found)),
                           posixpath.normpath(found.lstrip('/'))):
                if target in source:
                    todo.append(target)
    return seen


def entry_of(component):
    return contract(component)[0].removeprefix('payload/')


def module_sources(source):
    """The src files each child loads: its own packaging list, or, packaged with all of src, what its entry reaches."""
    found = {}
    for component in CATALOG_COMPONENTS:
        if component == 'container':
            continue
        paths = source_paths(component)
        found[component] = (closure([entry_of(component)], source) if 'src' in paths
                            else {name for name in paths if name in source})
    return found


def unnamed_data(source):
    """Data files no source names (read by directory): nobody can place them."""
    texts = {name: (ROOT / name).read_text(errors='ignore') for name in source}
    return {name for name in source if not name.endswith('.mjs')
            and not any(posixpath.basename(name) in text for other, text in texts.items() if other != name)}


def body_paths(offered):
    """What the image is built from, less the src files only an offered child loads: anything unplaced stays with the Body.
    A child with no catalog row runs from the image, so its files are the Body's too."""
    paths = json.loads(run('node', 'scripts/package-server.mjs', '--paths'))
    source = set(tracked('src'))
    loaded = module_sources(source)
    modules = (set().union(*(files for name, files in loaded.items() if name in offered))
               - set().union(*(files for name, files in loaded.items() if name not in offered)))
    named = {'src/' + found for name in tracked(*(path for path in paths if path != 'src')) if name not in FILE_LISTS
             for found in re.findall(r'(?<![\w-])src/([\w./-]+\.(?:mjs|cjs|json))', (ROOT / name).read_text(errors='ignore'))}
    named &= source
    # A Body file naming a child's entry launches or inspects that child: the file counts, not all it loads.
    entries = {entry_of(name) for name in offered if name != 'container'}
    body = closure((source - modules) | (named - entries), source) | named
    return paths + [':(exclude)' + name for name in sorted(source - body)]


def input_paths(component, offered=CATALOG_COMPONENTS):
    """Every repository path whose change changes the component's artifact. offered: the components the catalog has rows of."""
    if component == 'container':
        return body_paths(offered)
    paths = source_paths(component)
    if 'src' in paths:
        source = set(tracked('src'))
        paths = [path for path in paths if path != 'src'] + sorted(module_sources(source)[component] | unnamed_data(source))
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
    offered = dict.fromkeys(row['componentId'] for row in catalog['releases'])
    for component in offered:
        paths = input_paths(component, offered)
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


def commit_notes(component, since, head, offered=CATALOG_COMPONENTS):
    """Release-Note trailers of the commits that touched the component."""
    text = run('git', 'log', '--format=%(trailers:key=Release-Note,valueonly)', f'{since}..{head}', '--', *input_paths(component, offered))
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


def compose(artifacts):
    source = os.environ['SOURCE']
    # A part whose build failed keeps its current row; the next merge builds it again.
    built = [name for name, job in json.loads(os.environ['BUILT']).items() if name != 'plan' and job['result'] == 'success']
    require(built, 'DEVELOPER_NOTHING_BUILT')
    base = newest_candidate()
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

    offered = {row['componentId'] for row in base['releases']}
    catalog = next_catalog(base, public, built, source, row_for,
                           lambda *span: commit_notes(*span, offered), datetime.now(timezone.utc))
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
