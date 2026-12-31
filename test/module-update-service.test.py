import importlib.util
import os
import subprocess
import sys
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch, Mock

spec = importlib.util.spec_from_file_location('service', Path(__file__).parents[1] / 'scripts/module-update-service.py')
service = importlib.util.module_from_spec(spec)
spec.loader.exec_module(service)
host = service.host


class BundledModuleTests(unittest.TestCase):
    @unittest.skipIf(os.getuid() == 0, 'Non-root entry rejection only')
    def test_entry_rejects_non_root_with_fixed_diagnostic(self):
        result = subprocess.run([sys.executable, '-I', '-B', service.__file__], capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stderr, 'HOST_UPDATE_ROOT_REQUIRED\n')
        self.assertEqual(result.stdout, '')

    def test_shared_ledger_claim_and_namespace_loss_do_not_reexecute(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parents[1]) as directory:
            prefix = Path(directory)
            (prefix / 'state').mkdir(mode=0o700)
            config = {'release': 'a' * 40, 'platform': {'os': 'linux', 'arch': 'amd64'}}
            current = {'sourceCommit': config['release'], 'privateVolume': {'device': '1', 'inode': '2'}}
            calls = []
            updater = service.ModuleUpdater(prefix, prefix, config, uid=os.getuid(), inspect=lambda: current,
                execute=lambda *_args: calls.append('install') or dict(execution='succeeded', verification='succeeded',
                    cleanup='succeeded', rollback='not_needed', observed=current, error=None))
            updater.assert_model_binding = lambda observed, **_: self.assertEqual(observed, current)
            updater.module_volume = lambda *_args: current['privateVolume']
            target = {'componentId': 'usage', 'versionId': 'b' * 64}
            updater.planned_target = lambda plan: target
            plan_id, request_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
            host.atomic(updater.state / 'plans' / (plan_id + '.json'), dict(planId=plan_id, catalogSha256='a'*64, target=target,
                expected=current, expiresAt='2099-01-01T00:00:00+00:00', impact={'containerRestart': False}))
            updater.launcher = updater.worker  # Finite protocol fixture, no root/real installer claim.
            params = dict(requestId=request_id, planId=plan_id, confirmContainerRestart=False)
            updater.start(params); updater.wait_launches()
            result = updater.start(params)
            self.assertEqual(result['phase'], 'completed')
            self.assertEqual(updater.start(params), result)
            self.assertEqual(calls, ['install'])
            record = updater.read_operation(request_id)
            self.assertIn('pidNamespace', record['worker'])
            self.assertNotIn('unit', record['worker'])
            record.update(phase='applying', worker={**record['worker'], 'pidNamespace': 'different'})
            host.atomic(updater.state / 'operations' / request_id / 'operation.json', record)
            self.assertEqual(updater.get(request_id)['phase'], 'failed')
            self.assertEqual(calls, ['install'])
            with patch.object(host.HostUpdater, 'capabilities', return_value=dict(supported=True, reason=None, moduleInstallProtocol=1)):
                capability = updater.capabilities()
            self.assertFalse(capability['supported'])
            self.assertTrue(capability['moduleInstallSupported'])
            with self.assertRaises(host.Failure): updater.target('unused', 'unused')

    def test_sweep_deletes_only_moved_aside_releases_and_survives_one_failure(self):
        installer = service.load_module('sweep_fixture_installer', 'install-web-gateway-release.py')
        installer.ROOT_UID = os.getuid()
        with tempfile.TemporaryDirectory(dir=Path(__file__).parents[1]) as directory:
            private = Path(directory)
            sha, suffix = 'a' * 64, '.' + 'b' * 8 + '-bbbb-4bbb-8bbb-' + 'b' * 12
            gone = private / 'usage' / ('.remove-' + sha + suffix)
            code = private / 'memory-code' / ('.remove-' + sha + suffix)
            kept = private / 'usage/releases' / sha
            for path in [gone / 'payload', code, kept]: path.mkdir(parents=True, mode=0o755)
            (gone / 'payload/file').write_text('x'); os.chmod(gone / 'payload', 0o555); os.chmod(gone, 0o555)
            broken = private / 'lattice' / ('.remove-' + sha + suffix)
            broken.parent.mkdir(); broken.write_text('not a directory')
            with patch.object(service, 'load_module', return_value=installer), patch.object(service.sys, 'stderr') as stderr:
                service.sweep_removed_releases(private)
            self.assertFalse(gone.exists()); self.assertFalse(code.exists())
            self.assertTrue(kept.exists()); self.assertTrue(broken.exists())
            stderr.write.assert_called_once_with('MODULE_RELEASE_SWEEP_FAILED\n')

    def test_serve_sweeps_only_in_the_module_installer(self):
        class Server(service.contextlib.AbstractContextManager):
            def __init__(self, path, _updater): Path(path).touch()
            def __exit__(self, *_args): pass
            def serve_forever(self, **_kwargs): pass
        with tempfile.TemporaryDirectory(dir=Path(__file__).parents[1]) as directory:
            prefix = Path(directory); (prefix / 'state').mkdir(mode=0o700)
            config = {'release': 'a' * 40, 'platform': {'os': 'linux', 'arch': 'amd64'}}
            installer = service.ModuleUpdater(prefix, prefix, config, uid=os.getuid())
            # The container updater shares serve() and has no private folder.
            container = service.host.HostUpdater(prefix, config, uid=os.getuid())
            for updater, swept in [(container, 0), (installer, 1)]:
                with patch.object(host, 'trusted'), patch.object(service.os, 'chown'), patch.object(host, 'refresh_catalog'), \
                     patch.object(host, 'Server', Server), patch.object(service.signal, 'signal'), \
                     patch.object(service, 'sweep_removed_releases') as sweep:
                    service.serve(updater, prefix)
                self.assertEqual(sweep.call_count, swept)

    def test_runtime_install_verifies_stages_and_commits_next_launch_selection(self):
        spec = importlib.util.spec_from_file_location('runtime_fixture', Path(__file__).with_name('runtime-update.test.py'))
        fixture = importlib.util.module_from_spec(spec); spec.loader.exec_module(fixture)
        archive, receipt, expected = fixture.codex(b'v1')
        with tempfile.TemporaryDirectory(dir=Path(__file__).parents[1]) as directory:
            prefix = Path(directory); (prefix / 'state').mkdir(mode=0o700)
            runtime_root = prefix / 'runtime'; runtime_root.mkdir()
            incoming = prefix / 'incoming'; incoming.mkdir()
            (incoming / 'archive.tar.gz').write_bytes(Path(archive).read_bytes()); (incoming / 'bundle.json').write_text('{}')
            config = {'release': 'a' * 40, 'platform': {'os': 'linux', 'arch': 'amd64'}}
            updater = service.ModuleUpdater(prefix, prefix, config, uid=os.getuid())
            updater.assert_model_binding = lambda *_args, **_: None
            updater.inspect_current = lambda: {'sourceCommit': 'a' * 40}
            target = {'componentId': 'runtime-codex', 'versionId': expected['archiveSha256'], 'sourceCommit': expected['sourceCommit'],
                      'artifact': {'signerCommit': expected['signerCommit']}}
            updater.planned_target = lambda plan: target
            states = []
            updater.progress = lambda _directory, state: states.append(state)
            verified = Mock(returncode=0, stdout=__import__('json').dumps(receipt).encode())
            request = prefix / 'state' / 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'; request.mkdir()
            with patch.object(service, 'RUNTIME', runtime_root), patch.object(host, 'module_inputs', return_value=incoming), \
                 patch.object(service.subprocess, 'run', return_value=verified) as run:
                result = updater.install({'target': target, 'expected': {}}, request)
                self.assertEqual(run.call_args.args[0][1:3], ['/app/scripts/verify-runtime.py', 'runtime-codex'])
                self.assertEqual((result['execution'], result['verification']), ('succeeded', 'succeeded'))
                self.assertEqual(states, ['verifying', 'swapping'])
                runtime = service.load_module('runtime_update', 'runtime_update.py')
                generation, vector = runtime.read_current(runtime_root)
                self.assertEqual(vector['runtime-codex']['archiveSha256'], expected['archiveSha256'])
                self.assertTrue(updater.runtime_committed(request.name))
                self.assertFalse(updater.runtime_committed('dddddddd-dddd-4ddd-8ddd-dddddddddddd'))
                self.assertFalse(incoming.exists())
                verified.returncode = 1
                with self.assertRaises(host.Failure):
                    incoming.mkdir(); updater.install({'target': target, 'expected': {}}, request)

    def test_image_worker_and_existing_signed_installer_are_the_only_execution_paths(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).parents[1]) as directory:
            prefix = Path(directory)
            (prefix / 'state').mkdir(mode=0o700)
            updater = service.ModuleUpdater(prefix, prefix, {'release': 'a' * 40, 'platform': {'os': 'linux', 'arch': 'amd64'}}, uid=os.getuid())
            request_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
            with patch.object(service.subprocess, 'Popen') as launch:
                updater.launch_service(request_id)
                args, kwargs = launch.call_args
                self.assertEqual(args[0], ['/usr/bin/python3', '-I', '-B', str(Path(service.__file__).absolute()), '--worker', request_id])
                self.assertTrue(kwargs['start_new_session'])
                self.assertNotIn('DOCKER_HOST', kwargs['env'])
            incoming = prefix / 'usage' / ('b' * 64)
            incoming.mkdir(parents=True)
            target = dict(componentId='usage', versionId='b' * 64, sourceCommit='a' * 40, artifact={'signerCommit': 'c' * 40})
            plan = {'target': target, 'expected': {'binding': 'actual fixture'}}
            updater.planned_target = lambda _plan: target
            updater.assert_model_binding = Mock()
            updater.inspect_current = lambda: plan['expected']
            updater.progress = lambda *_: None  # This fixture calls the installer directly, outside job admission.
            installer = Mock()
            installer.expectation.return_value = {'archiveSha256': target['versionId']}
            installer.install.return_value = dict(versionId=target['versionId'], installed=True)
            with patch.object(host, 'module_inputs', return_value=incoming), patch.object(service, 'load_module', return_value=installer):
                result = updater.install(plan, prefix)
            installer.install.assert_called_once_with(prefix, incoming.parent, installer.expectation.return_value, 'usage')
            self.assertEqual(result['verification'], 'succeeded')
            self.assertFalse(incoming.exists())


if __name__ == '__main__': unittest.main()
