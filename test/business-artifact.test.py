import copy
import hashlib
import importlib.util
import json
import platform
import subprocess
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
from web_gateway_artifact import BUSINESS_FILES, BUSINESS_STATE, check_archive, validate_manifest, write_archive
from update_catalog import validate_business_archive
import module_artifact_verifier as verifier


class BusinessArtifacts(unittest.TestCase):
    def test_usage_background_agent_closure(self):
        required = {'payload/src/usage/background-agent-settings.mjs', 'payload/src/json-file.mjs'}
        _, manifest, _ = self.artifact('usage')
        self.assertTrue(required <= {row['path'] for row in manifest['files']})

    def test_lattice_payload_holds_every_relative_import(self):
        # #1187 added notices.mjs to core.mjs but not here: the signed child died on import (publish-lattice 2026-11-12).
        files = sorted(name.removeprefix('payload/') for name in BUSINESS_FILES['lattice'])
        script = """
import { SourceTextModule } from 'node:vm';
import { readFileSync } from 'node:fs';
import { dirname, posix, resolve } from 'node:path';
const files = JSON.parse(readFileSync(0, 'utf8')), selected = new Set(files), missing = [];
for (const file of files.filter(name => name.endsWith('.mjs'))) {
  const module = new SourceTextModule(readFileSync(resolve(process.argv[1], file), 'utf8'));
  for (const specifier of module.dependencySpecifiers.filter(name => name.startsWith('.'))) {
    const target = posix.normalize(posix.join(dirname(file), specifier));
    if (!selected.has(target)) missing.push({ from: file, target });
  }
}
process.stdout.write(JSON.stringify(missing));
"""
        missing = json.loads(subprocess.check_output(['node', '--experimental-vm-modules',
            '--input-type=module', '-e', script, str(ROOT)], input=json.dumps(files), text=True))
        self.assertEqual(missing, [])

    def test_approval_box_extension_payload_holds_every_relative_import(self):
        # Same trap as lattice (#1187): a new import in the child must also be in the payload list or the signed child dies on import.
        files = sorted(name.removeprefix('payload/') for name in BUSINESS_FILES['approval-box-extension'])
        script = """
import { SourceTextModule } from 'node:vm';
import { readFileSync } from 'node:fs';
import { dirname, posix, resolve } from 'node:path';
const files = JSON.parse(readFileSync(0, 'utf8')), selected = new Set(files), missing = [];
for (const file of files.filter(name => name.endsWith('.mjs'))) {
  const module = new SourceTextModule(readFileSync(resolve(process.argv[1], file), 'utf8'));
  for (const specifier of module.dependencySpecifiers.filter(name => name.startsWith('.'))) {
    const target = posix.normalize(posix.join(dirname(file), specifier));
    if (!selected.has(target)) missing.push({ from: file, target });
  }
}
process.stdout.write(JSON.stringify(missing));
"""
        missing = json.loads(subprocess.check_output(['node', '--experimental-vm-modules',
            '--input-type=module', '-e', script, str(ROOT)], input=json.dumps(files), text=True))
        self.assertEqual(missing, [])

    def test_every_business_module_holds_the_files_the_body_inventory_requires(self):
        # The body (web-gateway-release validateManifest) requires module-ipc, module-streams and module-locks of every business module except execution and conversation (Z218 lab: auth-mediation lacked module-locks).
        for component, files in BUSINESS_FILES.items():
            if component in ('execution', 'conversation'):
                continue
            for name in ('module-ipc', 'module-streams', 'module-locks'):
                self.assertIn(f'payload/src/{name}.mjs', files, component)

    def test_auth_mediation_payload_holds_every_relative_import(self):
        # Same trap as approval-box-extension: a new import in the child must also be in the payload list or the signed child dies on import.
        self.assert_relative_imports_listed('auth-mediation')

    def test_seat_clones_payload_holds_every_relative_import(self):
        self.assert_relative_imports_listed('seat-clones')

    def assert_relative_imports_listed(self, component):
        files = sorted(name.removeprefix('payload/') for name in BUSINESS_FILES[component])
        script = """
import { SourceTextModule } from 'node:vm';
import { readFileSync } from 'node:fs';
import { dirname, posix, resolve } from 'node:path';
const files = JSON.parse(readFileSync(0, 'utf8')), selected = new Set(files), missing = [];
for (const file of files.filter(name => name.endsWith('.mjs'))) {
  const module = new SourceTextModule(readFileSync(resolve(process.argv[1], file), 'utf8'));
  for (const specifier of module.dependencySpecifiers.filter(name => name.startsWith('.'))) {
    const target = posix.normalize(posix.join(dirname(file), specifier));
    if (!selected.has(target)) missing.push({ from: file, target });
  }
}
process.stdout.write(JSON.stringify(missing));
"""
        missing = json.loads(subprocess.check_output(['node', '--experimental-vm-modules',
            '--input-type=module', '-e', script, str(ROOT)], input=json.dumps(files), text=True))
        self.assertEqual(missing, [])

    def test_usage_secret_reference_closure_and_encoding(self):
        _, manifest, _ = self.artifact('usage')
        paths = {row['path'] for row in manifest['files']}
        self.assertIn('payload/src/usage/secret-credentials.mjs', paths)
        self.assertNotIn('payload/src/usage/onepassword-source.mjs', paths)
        self.assertNotIn('payload/src/usage/native-secret-credentials.mjs', paths)
        exported = json.loads(subprocess.check_output(['node', '--input-type=module', '-e',
            "import {USAGE_STATE_COMPATIBILITY as state} from './src/usage/state-compatibility.mjs'; process.stdout.write(JSON.stringify(state))"], cwd=ROOT))
        self.assertEqual(BUSINESS_STATE['usage'], exported)
        self.assertEqual(exported['secretEncoding'], 'stored-or-private-reference-v2')

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.addCleanup(self.temp.cleanup)
        self.arch = {'x86_64': 'amd64', 'aarch64': 'arm64'}[platform.machine()]

    def artifact(self, component):
        root = self.root / component; root.mkdir()
        for name in BUSINESS_FILES[component]:
            path = root / name; path.parent.mkdir(parents=True, exist_ok=True); path.write_text(name)
        archive = root / 'archive.tar.gz'
        write_archive(root / 'payload', archive, 'a' * 40, self.arch, component=component)
        with archive.open('rb') as stream: manifest, digest = check_archive(stream, component=component)
        return archive, manifest, digest

    def test_manifest_rejects_missing_entry_and_changed_state(self):
        for component in BUSINESS_FILES:
            _, manifest, _ = self.artifact(component)
            extra = copy.deepcopy(manifest); extra['files'].append(dict(path='payload/src/other-engine.mjs', bytes=0, sha256='b' * 64))
            self.assertIs(validate_manifest(extra, component=component), extra)
            for change in [lambda m: m.update(files=[r for r in m['files'] if r['path'] != m['entry']]),
                           lambda m: m['runtime']['stateCompatibility'].update(unknown='new'),
                           lambda m: m['runtime'].update(parentProtocol=2)]:
                value = copy.deepcopy(manifest); change(value)
                with self.subTest(component=component), self.assertRaises(ValueError):
                    validate_manifest(value, component=component)

    def test_catalog_manifest_consumer_are_bound_to_same_source_and_state(self):
        for component in BUSINESS_FILES:
            _, manifest, _ = self.artifact(component)
            state = BUSINESS_STATE[component]
            release = dict(componentId=component, sourceCommit='a' * 40, platform=dict(os='linux', arch=self.arch),
                compatibility=dict(nodeMajor=26, parentProtocol=1, stateSchema=None, containerUpdate=None, stateCompatibility=state))
            validate_business_archive(release, manifest, state)
            for changed in [{**state, 'unknown': True}, {}]:
                with self.assertRaises(ValueError): validate_business_archive(release, manifest, changed)
            with self.assertRaises(ValueError): validate_business_archive({**release, 'sourceCommit': 'b' * 40}, manifest, state)

    def test_catalog_row_keeps_its_published_state_and_only_form_is_checked(self):
        from update_catalog import validate_business_compatibility
        base = dict(nodeMajor=26, parentProtocol=1, stateSchema=None, containerUpdate=None)
        published = {**BUSINESS_STATE['usage'], 'secretEncoding': 'utf8-exclusive-0600'}
        self.assertEqual(validate_business_compatibility('usage', {**base, 'stateCompatibility': published})['stateCompatibility'], published)
        validate_business_compatibility('execution', {**base, 'stateCompatibility': 'bellteam.execution-state.v1'})
        for bad in [None, {}, [], 'Bad State!', {'Key': 'v'}, {'k': {'nested': 1}}, {'k': -1}, {'k': True}, {'k': ['x\n']}, {f'k{i}': 'v' for i in range(33)}]:
            with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, 'UPDATE_MODULE_STATE_INCOMPATIBLE'):
                validate_business_compatibility('usage', {**base, 'stateCompatibility': bad})
        with self.assertRaises(ValueError): validate_business_compatibility('usage', {**base, 'parentProtocol': 2, 'stateCompatibility': published})
        release = dict(componentId='usage', sourceCommit='a' * 40, platform=dict(os='linux', arch=self.arch), compatibility={**base, 'stateCompatibility': published})
        _, manifest, _ = self.artifact('usage')
        with self.assertRaisesRegex(ValueError, 'UPDATE_MODULE_ARCHIVE_INCOMPATIBLE'): validate_business_archive(release, manifest, BUSINESS_STATE['usage'])

    def test_trusted_image_state_must_match_after_official_signature(self):
        for component in BUSINESS_FILES:
            archive, manifest, _ = self.artifact(component)
            expected = dict(archiveSha256=hashlib.sha256(archive.read_bytes()).hexdigest(), sourceCommit='a' * 40, signerCommit='a' * 40)
            def output(command, **options):
                return '26\n' if '-p' in command else json.dumps(manifest['runtime']['stateCompatibility'])
            with archive.open('rb') as a, archive.open('rb') as b, archive.open('rb') as t, patch.object(verifier, 'verify_signature') as signature, patch.object(verifier.subprocess, 'check_output', side_effect=output):
                self.assertEqual(verifier.authenticate(a, b, t, verifier.policy_for(component), expected, component=component)['manifest'], manifest)
                signature.assert_called_once()
            with archive.open('rb') as a, archive.open('rb') as b, archive.open('rb') as t, patch.object(verifier, 'verify_signature'), patch.object(verifier.subprocess, 'check_output', side_effect=['26\n', '{}']):
                with self.assertRaises(ValueError):
                    verifier.authenticate(a, b, t, verifier.policy_for(component), expected, component=component)
            # A stale Python literal must not refuse an archive that matches the trusted image JS export (Mika, 22737f56 usage install).
            stale = {component: {'stale': 'literal'}}
            with archive.open('rb') as a, archive.open('rb') as b, archive.open('rb') as t, patch.object(verifier, 'verify_signature'), \
                    patch.object(verifier.subprocess, 'check_output', side_effect=output), patch.dict(BUSINESS_STATE, stale):
                self.assertEqual(verifier.authenticate(a, b, t, verifier.policy_for(component), expected, component=component)['manifest'], manifest)

    def test_unknown_component_cannot_select_signer(self):
        with self.assertRaises(ValueError): verifier.policy_for('arbitrary')
        self.assertNotEqual(verifier.policy_for('usage'), verifier.policy_for('diagnostics'))

    def test_installer_rejects_cross_component_receipt_before_publication(self):
        spec = importlib.util.spec_from_file_location('installer', ROOT / 'scripts/install-web-gateway-release.py')
        installer = importlib.util.module_from_spec(spec); spec.loader.exec_module(installer)
        for component in BUSINESS_FILES:
            archive, manifest, manifest_sha = self.artifact(component)
            expected = dict(archiveSha256=hashlib.sha256(archive.read_bytes()).hexdigest(), sourceCommit='a' * 40, signerCommit='a' * 40)
            receipt = dict(schema=f'bellteam.{component}.verification.v1', archiveSha256=expected['archiveSha256'], manifestSha256=manifest_sha,
                manifest=manifest, verification=dict(method='github-oidc-attestation', repositoryId='1404510084'))
            target = self.root / (component + '-installed'); target.mkdir()
            wrong = copy.deepcopy(receipt); wrong['manifest']['component'] = 'members'
            with self.assertRaises(ValueError): installer.extract(archive, wrong, expected, target, component)
            self.assertEqual(list(target.iterdir()), [])
            try:
                installer.extract(archive, receipt, expected, target, component)
                installed = json.loads((target / 'installation.json').read_text())
                self.assertEqual(installed['component'], component)
                self.assertEqual((target.stat().st_mode & 4095), 0o555)
                for row in manifest['files']:
                    self.assertEqual(hashlib.sha256((target / row['path']).read_bytes()).hexdigest(), row['sha256'])
                    self.assertEqual((target / row['path']).stat().st_mode & 4095, 0o444)
            finally:
                for path in [target, *target.rglob('*')]:
                    if path.is_dir(): path.chmod(0o700)

    def test_probe_parent_dependencies_are_outside_child_payload(self):
        spec = importlib.util.spec_from_file_location('probe', ROOT / 'test/helpers/members-artifact-probe.py')
        probe = importlib.util.module_from_spec(spec); spec.loader.exec_module(probe)
        app = self.root / 'app'; app.mkdir(); (app / 'child-only').write_text('fixed')
        created = []
        with patch.object(probe, 'APP', app):
            parent = probe.stage_parent_probe('usage', created)
        self.assertFalse(parent.is_relative_to(app))
        self.assertEqual(sorted(p.name for p in app.iterdir()), ['child-only'])
        self.assertTrue((parent.parent.parent / 'src/members-admission.mjs').is_file())
        import shutil
        for path in created: shutil.rmtree(path)


if __name__ == '__main__': unittest.main()
