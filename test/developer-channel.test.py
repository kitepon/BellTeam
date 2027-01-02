"""Developer channel: which parts a commit changes, and which rows the next candidate catalog moves. No network."""
from datetime import datetime, timezone
import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
import developer_channel as channel
from update_catalog import CATALOG_COMPONENTS, validate_catalog

OLD, NEW = 'a' * 40, 'b' * 40
DIGEST = 'sha256:' + 'c' * 64
NOTICE = '古いデータは、自動で消えます。'


def catalog():
    return json.loads((ROOT / 'config/update-catalog.json').read_text())


class DeveloperChannel(unittest.TestCase):
    def test_every_catalog_component_has_inputs_and_a_caller(self):
        workflow = (ROOT / '.github/workflows/developer-channel.yml').read_text()
        for component in CATALOG_COMPONENTS:
            with self.subTest(component=component):
                self.assertTrue(channel.input_paths(component))
                self.assertIn(f"contains(fromJSON(needs.plan.outputs.components), '{component}')", workflow)

    def test_a_commit_builds_the_parts_that_load_the_changed_files(self):
        # Real git over a copy of this repository: pathspec prefixes and excludes are what a name-matching mock hid.
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory) / 'repo'
            subprocess.run(['git', 'clone', '-q', '--shared', str(ROOT), str(repo)], check=True)
            # The working tree's own version of what is under test.
            for name in subprocess.check_output(['git', 'ls-files', '-z', 'src', 'scripts'], cwd=ROOT, text=True).split('\0')[:-1]:
                (repo / name).write_bytes((ROOT / name).read_bytes())
            git = ['git', '-C', str(repo), '-c', 'user.name=t', '-c', 'user.email=t@invalid']
            def commit():
                subprocess.run([*git, 'commit', '-qam', 'x', '--allow-empty'], check=True)
                return subprocess.check_output([*git, 'rev-parse', 'HEAD'], text=True).strip()
            with patch.object(channel, 'ROOT', repo):
                def built_by(edited):
                    before = commit()
                    with (repo / edited).open('a') as file:
                        file.write('\n')
                    commit()
                    rows = [dict(componentId=name, sourceCommit=before) for name in CATALOG_COMPONENTS if name in catalog_components]
                    return channel.changed(dict(releases=rows))
                catalog_components = {row['componentId'] for row in catalog()['releases']}
                self.assertEqual(built_by('src/lattice/core.mjs'), ['lattice'])
                self.assertEqual(built_by('src/work-graph/core.mjs'), ['work-graph'])
                self.assertIn('container', built_by('src/supervisor.mjs'))
                self.assertIn('container', built_by('src/http-server.mjs'))
                self.assertIn('container', built_by('src/auth-mediation/run.mjs'))  # the run host runs from the image
                # No catalog row: the child runs from the image, so its change is the Body's.
                catalog_components = catalog_components - {'diagram-view'}
                self.assertEqual(built_by('src/diagram-view/layout.mjs'), ['container'])
                catalog_components = catalog_components | {'diagram-view'}
                self.assertEqual(built_by('src/diagram-view/layout.mjs'), ['diagram-view'])

    def test_only_built_rows_move_and_the_result_is_a_valid_catalog(self):
        base = catalog()
        for row in base['releases']:
            if row['componentId'] == 'container':
                row['changes'] = [NOTICE, '前の変更']
        now = datetime(2027, 1, 2, tzinfo=timezone.utc)
        with tempfile.TemporaryDirectory() as directory:
            def row_for(old):
                if old['componentId'] == 'container':
                    return channel.image_row(old, NEW, DIGEST)
                archive = Path(directory) / f"{old['componentId']}-{NEW}-linux-{old['platform']['arch']}.tar.gz"
                runtime = {key: value for key, value in old['compatibility'].items() if value is not None}
                runtime['stateCompatibility'] = dict(state='next')
                raw = json.dumps(dict(runtime=runtime)).encode()
                with tarfile.open(archive, 'w:gz') as stream:
                    item = tarfile.TarInfo('manifest.json'); item.size = len(raw)
                    stream.addfile(item, io.BytesIO(raw))
                Path(str(archive) + '.sigstore.json').write_bytes(b'{}')
                return channel.module_row(old, NEW, archive, 'updates-20270102T000000Z')
            built = ['container', 'lattice']
            result = channel.dated(channel.next_catalog(base, base, built, NEW, row_for, lambda *_: ['新しい変更'], now), now)
        validate_catalog(result, now=now.timestamp(), strict=True)
        for old, row in zip(base['releases'], result['releases']):
            if row['componentId'] not in built:
                self.assertEqual(row, old)
                continue
            self.assertEqual(row['sourceCommit'], NEW)
        rows = {row['componentId']: row for row in result['releases']}
        self.assertEqual(rows['container']['changes'], [NOTICE, '新しい変更'])
        self.assertEqual(rows['lattice']['compatibility']['stateCompatibility'], dict(state='next'))

    def test_notes_cover_everything_since_the_public_version(self):
        public, unreleased = dict(versionId='1', changes=['公開済み']), dict(versionId='2', changes=['未公開', channel.PLAIN])
        self.assertEqual(channel.changes('usage', unreleased, public, ['今回'], '2027-01-02'), ['今回', '未公開'])
        self.assertEqual(channel.changes('usage', public, public, [], '2027-01-02'), [channel.PLAIN])


if __name__ == '__main__':
    unittest.main()
