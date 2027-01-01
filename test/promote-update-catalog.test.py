#!/usr/bin/env python3
import hashlib
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
spec = importlib.util.spec_from_file_location('promotion', ROOT / 'scripts/promote-update-catalog.py')
promotion = importlib.util.module_from_spec(spec)
spec.loader.exec_module(promotion)

OLD, TESTED, NEWER = 'updates-20270101T000000Z', 'updates-20270102T000000Z', 'updates-20270103T000000Z'
DIGEST, SOURCE = 'sha256:' + 'b' * 64, 'a' * 40


class Promotion(unittest.TestCase):
    def setUp(self):
        # The validators have their own tests; here only that fetch asks them before it names an image.
        for name in ('validate_catalog', 'validate_runtime_catalog'):
            patcher = mock.patch.object(promotion, name, lambda value, **_: value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def gh(self, latest, signer='1404510084', runtime_of=None):
        self.calls, self.latest = [], latest

        def run(*args):
            self.calls.append(args)
            if args[:2] == ('api', 'repos/kitepon/BellTeam/releases/latest'):
                return json.dumps({'tag_name': self.latest})
            if args[0] == 'api':
                return json.dumps({'draft': False, 'assets': [{'name': n} for n in promotion.ASSETS]})
            if args[:2] == ('release', 'download'):
                rows = [{'componentId': 'container', 'versionId': DIGEST, 'sourceCommit': SOURCE}] * 2
                raw = json.dumps({'releases': rows}).encode()
                directory = args[args.index('--dir') + 1]
                Path(directory, 'catalog.json').write_bytes(raw)
                sha = runtime_of or hashlib.sha256(raw).hexdigest()
                Path(directory, 'runtime-catalog.json').write_text(json.dumps({'catalogSha256': sha}))
            if args[0] == 'attestation':
                return json.dumps([{'verificationResult': {'signature': {'certificate': {'sourceRepositoryIdentifier': signer}}}}])
            if args[:2] == ('release', 'edit'):
                self.latest = args[2]
            return ''
        return mock.patch.object(promotion, 'gh', run)

    def test_fetch_gives_the_container_of_the_release(self):
        with tempfile.TemporaryDirectory() as directory, self.gh(OLD):
            self.assertEqual(promotion.fetch(TESTED, directory), {'digest': DIGEST, 'source': SOURCE})
            self.assertEqual(sum(c[0] == 'attestation' for c in self.calls), 2)

    def test_older_than_latest_and_foreign_signer_stop(self):
        with tempfile.TemporaryDirectory() as directory:
            with self.gh(NEWER), self.assertRaisesRegex(Exception, 'OLDER_THAN_LATEST'):
                promotion.fetch(TESTED, directory)
            with self.gh(OLD, signer='1'), self.assertRaisesRegex(Exception, 'SIGNATURE'):
                promotion.fetch(TESTED, directory)

    def test_runtime_catalog_of_another_catalog_stops(self):
        with tempfile.TemporaryDirectory() as directory, self.gh(OLD, runtime_of='0' * 64):
            with self.assertRaisesRegex(Exception, 'RUNTIME_MISMATCH'):
                promotion.fetch(TESTED, directory)

    def test_latest_flips_and_repeats(self):
        wanted = f'https://github.com/kitepon/BellTeam/releases/download/{TESTED}/catalog.json'
        with mock.patch.object(promotion.subprocess, 'check_output', return_value=wanted):
            for before in (OLD, TESTED):
                with self.gh(before):
                    promotion.make_latest(TESTED)
                    self.assertIn(('release', 'edit', TESTED, '--repo', 'kitepon/BellTeam', '--prerelease=false', '--latest'), self.calls)
            with self.gh(NEWER), self.assertRaisesRegex(Exception, 'OLDER_THAN_LATEST'):
                promotion.make_latest(TESTED)


if __name__ == '__main__':
    unittest.main()
