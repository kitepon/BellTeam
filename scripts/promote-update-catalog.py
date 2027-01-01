#!/usr/bin/env python3
"""Promote a released candidate catalog to stable, publishing its signed assets unchanged (promote-update-catalog.yml).

fetch TAG DIR: refuse a tag older than Latest, download the four assets, verify both signatures, print the container digest and source.
latest TAG: flip the release to Latest and read it back. A stopped run is repeated with the same tag.
"""
from pathlib import Path
import hashlib
import json
import re
import subprocess
import sys
import time

from update_catalog import strict_json, require, validate_catalog, validate_runtime_catalog

REPO = 'kitepon/BellTeam'
TAG = re.compile(r'updates-[0-9]{8}T[0-9]{6}Z')
ASSETS = ['catalog.json', 'catalog.json.sigstore.json', 'runtime-catalog.json', 'runtime-catalog.json.sigstore.json']


def gh(*args):
    return subprocess.check_output(['gh', *args], text=True)


def latest_tag():
    return json.loads(gh('api', f'repos/{REPO}/releases/latest'))['tag_name']


def require_not_older(tag):
    # Updaters refuse a catalog older than the one they hold, so Latest never goes back. The tag is the publication time.
    require(TAG.fullmatch(tag), 'UPDATE_PROMOTION_TAG_INVALID')
    require(tag >= latest_tag(), 'UPDATE_PROMOTION_OLDER_THAN_LATEST')


def fetch(tag, directory):
    require_not_older(tag)
    release = json.loads(gh('api', f'repos/{REPO}/releases/tags/{tag}'))
    require(release['draft'] is False and set(ASSETS) <= {a['name'] for a in release['assets']}, 'UPDATE_PROMOTION_RELEASE_INVALID')
    gh('release', 'download', tag, '--repo', REPO, '--dir', str(directory), '--clobber', *[x for name in ASSETS for x in ('--pattern', name)])
    for name in ('catalog.json', 'runtime-catalog.json'):
        verified = json.loads(gh('attestation', 'verify', str(Path(directory, name)), '--repo', REPO,
            '--signer-workflow', f'{REPO}/.github/workflows/publish-update-catalog.yml', '--source-ref', 'refs/heads/main',
            '--deny-self-hosted-runners', '--bundle', str(Path(directory, name + '.sigstore.json')),
            '--custom-trusted-root', 'config/web-gateway-trusted-root.jsonl', '--format', 'json'))
        require(verified and all(v['verificationResult']['signature']['certificate']['sourceRepositoryIdentifier'] == '1404510084'
                                 for v in verified), 'UPDATE_PROMOTION_SIGNATURE_INVALID')
    # Before the image is retagged: an expired or mismatched catalog must not move GHCR latest.
    raw = Path(directory, 'catalog.json').read_bytes()
    catalog = validate_catalog(strict_json(raw), strict=True)
    runtime = validate_runtime_catalog(strict_json(Path(directory, 'runtime-catalog.json').read_bytes()))
    require(runtime['catalogSha256'] == hashlib.sha256(raw).hexdigest(), 'UPDATE_PROMOTION_RUNTIME_MISMATCH')
    rows = [r for r in catalog['releases'] if r['componentId'] == 'container']
    images = {(r['versionId'], r['sourceCommit']) for r in rows}
    require(len(images) == 1, 'UPDATE_PROMOTION_CONTAINER_ROW_INVALID')
    digest, source = images.pop()
    return dict(digest=digest, source=source)


def make_latest(tag, attempts=10):
    require_not_older(tag)  # again: a publication may have landed since fetch
    gh('release', 'edit', tag, '--repo', REPO, '--prerelease=false', '--latest')
    require(latest_tag() == tag, 'UPDATE_PROMOTION_NOT_LATEST')
    wanted = f'https://github.com/{REPO}/releases/download/{tag}/catalog.json'
    for _ in range(attempts):
        location = subprocess.check_output(['curl', '-sS', '-o', '/dev/null', '-w', '%{redirect_url}',
            f'https://github.com/{REPO}/releases/latest/download/catalog.json?fresh={time.time_ns()}'], text=True)
        if location == wanted:
            return
        time.sleep(6)
    require(False, 'UPDATE_PROMOTION_DOWNLOAD_NOT_LATEST')


if __name__ == '__main__':
    command, tag, *rest = sys.argv[1:]
    if command == 'fetch':
        for key, value in fetch(tag, rest[0]).items():
            print(f'{key}={value}')
    else:
        require(command == 'latest', 'UPDATE_PROMOTION_COMMAND_INVALID')
        make_latest(tag)
