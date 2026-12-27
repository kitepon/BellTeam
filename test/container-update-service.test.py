import importlib.util
import io
from types import SimpleNamespace
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import PropertyMock, patch

spec = importlib.util.spec_from_file_location('container_service', Path(__file__).parents[1] / 'scripts/container-update-service.py')
service = importlib.util.module_from_spec(spec)
spec.loader.exec_module(service)
host = service.host


class ContainerUpdaterTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(dir=Path(__file__).parents[1])
        self.addCleanup(self.temporary.cleanup)
        self.prefix = Path(self.temporary.name)
        (self.prefix / 'state').mkdir(mode=0o700)
        self.config = dict(projectName='fixed-project', workerImage='sha256:' + 'a' * 64,
                           volumeName='fixed-project-container-updater', volumeRoot='/var/lib/docker/volumes/fixed/_data',
                           release='b' * 40, platform=dict(os='linux', arch='amd64'),
                           docker=service.DOCKER, python=sys.executable, shell='/bin/sh')
        self.current = dict(containerId='1' * 64, imageId=self.config['workerImage'], sourceCommit='b' * 40,
                            imageRef='ghcr.io/kitepon/bellteam-server@sha256:' + 'c' * 64, health='healthy')
        self.updater = service.ContainerUpdater(self.prefix, self.config, uid=os.getuid(), inspect=lambda: self.current)
        self.identifier = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
        self.record = dict(id='2' * 64, image=self.config['workerImage'], running=True, started='fixed-birth',
                           labels={'bellteam.container-update.request': self.identifier,
                                   'bellteam.container-update.project': self.config['projectName']})

    def test_failed_launch_removes_the_never_started_worker_without_force(self):
        commands = []
        def command(args, **options):
            commands.append((args, options))
            if args[1] == 'run': raise subprocess.CalledProcessError(125, args)
            return b''
        self.updater.command = command
        with self.assertRaises(subprocess.CalledProcessError): self.updater.launch_service(self.identifier)
        self.assertEqual(commands[0][1], {'timeout': None})
        self.assertEqual(commands[1][0][1:], ['rm', self.updater.worker_name(self.identifier)])

    def test_fixed_docker_worker_authority_and_identity_survive_admission_image_change(self):
        commands = []
        def command(args, **options):
            commands.append(args)
            return json.dumps(self.record).encode() if args[1:3] == ['container', 'inspect'] else b'2' * 64
        self.updater.command = command
        self.updater.launch_service(self.identifier)
        args = commands[0]
        self.assertIn('--detach', args); self.assertIn('--rm', args)
        self.assertNotIn('--restart', args)  # Docker's default is no restart; compatible with --rm.
        self.assertEqual(args[args.index('--entrypoint') + 1:],
                         ['/usr/bin/python3', self.config['workerImage'], '-I', '-B', service.ENTRY, '--worker', self.identifier])
        mounts = [args[i + 1] for i, value in enumerate(args[:-1]) if value == '--mount']
        self.assertEqual(len(mounts), 3)
        self.assertTrue(all('fixed-project-container-updater' in value or value == 'type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock' for value in mounts))
        self.assertNotIn('--privileged', args); self.assertNotIn('--env', args)
        worker = self.updater.worker_identity(self.identifier)
        self.config['workerImage'] = 'sha256:' + 'd' * 64  # A new daemon reads the same in-flight operation.
        self.assertTrue(self.updater.worker_alive(worker))
        self.record['started'] = 'different-birth'
        self.assertFalse(self.updater.worker_alive(worker))
        self.record['started'] = 'fixed-birth'; self.record['labels']['bellteam.container-update.project'] = 'other'
        self.assertFalse(self.updater.worker_alive(worker))
        with self.assertRaises(host.Failure): self.updater.launch_service('not-a-uuid')
        self.assertEqual(sum(args[1:2] == ['run'] for args in commands), 1)

    def test_one_claim_durable_ack_same_id_get_and_lost_worker_never_relaunch(self):
        self.updater.command = lambda *_args, **_kwargs: json.dumps(self.record).encode()
        self.updater.assert_model_binding = lambda *_args, **_: None
        target = dict(componentId='container', versionId='sha256:' + 'e' * 64)
        self.updater.planned_target = lambda _plan: target
        plan_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
        host.atomic(self.updater.state / 'plans' / (plan_id + '.json'),
                    dict(planId=plan_id, catalogSha256='a'*64, target=target, expected=self.current, expiresAt='2099-01-01T00:00:00Z',
                         impact=dict(containerRestart=True)))
        effects = []
        def execute(_plan,directory):
            effects.append('once');self.updater.progress(directory,'verifying');self.updater.progress(directory,'swapping')
            return dict(execution='succeeded',verification='succeeded',cleanup='succeeded',rollback='not_needed',observed=self.current,error=None)
        self.updater.execute=execute
        self.updater.launcher = self.updater.worker
        params = dict(requestId=self.identifier, planId=plan_id, confirmContainerRestart=True)
        self.updater.start(params); self.updater.wait_launches()
        self.assertEqual(self.updater.start(params)['phase'], 'completed')
        self.assertEqual(effects, ['once'])
        value = self.updater.read_operation(self.identifier)
        self.assertEqual(value['worker']['containerId'], self.record['id'])
        self.assertTrue((self.updater.state / 'operations' / self.identifier / 'claimed').is_file())
        value['phase'] = 'applying'
        job=self.updater.read_job(self.identifier);job['state']='swapping';job['transitions']=job['transitions'][:-1];job['updatedAtNs']=job['transitions'][-1]['atNs']
        host.atomic(self.updater.state/'jobs'/(self.identifier+'.json'),job)
        host.atomic(self.updater.state / 'operations' / self.identifier / 'operation.json', value)
        self.updater.launcher = lambda _id: self.fail('GET/repeated UUID must not launch')
        self.record['running'] = False
        self.assertEqual(self.updater.get(self.identifier)['phase'], 'failed')
        self.assertEqual(self.updater.start(params)['phase'], 'failed')
        self.assertEqual(effects, ['once'])
        with self.assertRaises(host.Failure): self.updater.module_target('any', 'any', 'any')

    def test_configure_binds_final_normal_and_rejects_changed_current_or_foreign_volume(self):
        normal = dict(name=self.config['projectName'], services=dict(bellteam=dict(image=self.current['imageId'], environment={'LARGE_SETTING': 'x' * 70000})))
        metadata = dict(Name=self.config['volumeName'], Driver='local', Options={},
                        Mountpoint=self.config['volumeRoot'], Labels={
                            'com.docker.compose.project': self.config['projectName'],
                            'com.docker.compose.volume': 'container-updater'})
        actual_class = service.ContainerUpdater
        def create(prefix, config):
            updater = actual_class(prefix, config, uid=os.getuid())
            updater.command = lambda *_args, **_kwargs: json.dumps(metadata).encode()
            updater.inspect_current = lambda: self.current
            updater.assert_model_binding = lambda current, model: self.assertEqual((current, model), (self.current, normal))
            return updater
        def configure():
            with patch.object(service, 'PREFIX', self.prefix), \
                 patch.object(service, 'distribution', return_value=(self.config['release'], self.config['platform'])), \
                 patch.object(service, 'ContainerUpdater', side_effect=create), \
                 patch.object(sys, 'stdin', SimpleNamespace(buffer=io.BytesIO(json.dumps(normal).encode()))):
                service.configure()
        (self.prefix / 'installation').mkdir()
        configure()
        saved = (self.prefix / 'config.json').read_bytes()
        self.assertEqual(host.read_json(self.prefix / 'installation/normal.json', os.getuid(), host.CATALOG_LIMIT), normal)
        self.assertEqual(json.loads(saved)['installRoot'], self.config['volumeRoot'] + '/installation/work')
        self.assertEqual(json.loads(saved)['channel'], 'stable')  # no BELLTEAM_UPDATE_CHANNEL in the model = stable
        self.current['sourceCommit'] = 'f' * 40
        with self.assertRaises(host.Failure): configure()
        self.current['sourceCommit'] = self.config['release']
        metadata['Options'] = {'device': '/foreign'}
        with self.assertRaises(host.Failure): configure()
        self.assertEqual((self.prefix / 'config.json').read_bytes(), saved)

    def test_shared_installer_uses_image_code_root_and_preserves_extra_service_settings(self):
        release = self.prefix / 'image'; (release / 'scripts').mkdir(parents=True)
        (release / 'scripts/cleanup-deploy-images.py').write_text('# mocked cleanup')
        install = self.prefix / 'work'; install.mkdir()
        (self.prefix / 'installation').mkdir()
        normal = dict(name='fixed-project', services=dict(bellteam=dict(image=self.current['imageId']),
                     dependency=dict(image='separate:image', environment=dict(KEEP='literal-$$value'))))
        host.atomic(self.prefix / 'installation/normal.json', normal)
        self.config['installRoot'] = str(install)
        (release / 'install.sh').write_text('''#!/bin/sh
set -eu
test -z "${MUST_NOT_LEAK:-}"
saved="$BELLTEAM_INSTALL_DIR/.bellteam-compose.ABC123"
mkdir "$saved"
cp "$COMPOSE_FILE" "$saved/normal.json"
cp "$BELLTEAM_PREVIOUS_COMPOSE" "$saved/previous-normal.json"
cp "$(dirname "$BELLTEAM_PREVIOUS_COMPOSE")/previous-runtime.json" "$saved/previous-runtime.json"
printf 'saved-compose=%s\\n' "$saved"
touch "$BELLTEAM_INSTALL_DIR/applied"
''')
        selected = 'sha256:' + 'f' * 64
        def command(args, **options):
            return selected.encode() if args[1:3] == ['image', 'inspect'] else b''
        self.updater.command = command
        self.updater.inspect_current = lambda: ({**self.current, 'imageId': selected, 'sourceCommit': 'e' * 40}
            if (install / 'applied').exists() else self.current)
        self.updater.assert_model_binding = lambda *_args, **_: None
        plan = dict(target=dict(componentId='container', sourceCommit='e' * 40,
                    artifact=dict(reference='ghcr.io/kitepon/bellteam-server@sha256:' + 'e' * 64)),
                    expected=self.current, planId='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')
        directory = self.updater.state / 'result'; directory.mkdir()
        self.updater.progress = lambda *_: None  # Direct installer fixture; job progression is checked separately.
        with patch.object(service.ContainerUpdater, 'code_root', new_callable=PropertyMock, return_value=release), \
             patch.dict(os.environ, {'MUST_NOT_LEAK': 'private'}):
            result = host.execute_installer(self.updater, plan, directory)
        self.assertEqual(result['verification'], 'succeeded')
        saved = host.read_json(self.prefix / 'installation/normal.json', os.getuid())
        self.assertEqual(saved['services']['dependency'], normal['services']['dependency'])
        self.assertEqual(saved['services']['bellteam']['image'], plan['target']['artifact']['reference'])

    def test_memory_info_and_execute_memory_limit_persist_and_rollback(self):
        release = self.prefix / 'image'; (release / 'scripts').mkdir(parents=True)
        install = self.prefix / 'work'; install.mkdir()
        (self.prefix / 'installation').mkdir()
        normal = dict(name='fixed-project', services=dict(bellteam=dict(image=self.current['imageId'], mem_limit='20g')))
        host.atomic(self.prefix / 'installation/normal.json', normal)
        self.config['installRoot'] = str(install)
        (release / 'install.sh').write_text('''#!/bin/sh
set -eu
if [ "${1:-}" = "--recover" ]; then
  rm -f "$BELLTEAM_INSTALL_DIR/applied"
  exit 0
fi
saved="$BELLTEAM_INSTALL_DIR/.bellteam-compose.MEM123"
mkdir -p "$saved"
cp "$COMPOSE_FILE" "$saved/normal.json"
cp "$BELLTEAM_PREVIOUS_COMPOSE" "$saved/previous-normal.json"
printf 'saved-compose=%s\\n' "$saved"
touch "$BELLTEAM_INSTALL_DIR/applied"
''')
        gib = 1024 ** 3
        def command(args, **options):
            if args[1:3] == ['info', '--format']: return str(64 * gib).encode()
            if args[1:3] == ['container', 'inspect']:
                return str(48 * gib if (install / 'applied').exists() else 20 * gib).encode()
            return b''
        self.updater.command = command
        self.updater.inspect_current = lambda: self.current
        self.updater.assert_model_binding = lambda *_args, **_: None
        self.updater.progress = lambda *_: None

        info = self.updater.memory_info()
        self.assertEqual(info['hostTotalBytes'], 64 * gib)
        self.assertEqual(info['containerLimitBytes'], 20 * gib)
        self.assertEqual(info['configuredMemLimit'], '20g')
        self.assertEqual(info['maxGb'], 60)

        plan = dict(target=dict(componentId='container-memory', versionId=self.current['imageId'],
                                sourceCommit=self.current['sourceCommit'], limitGb=48, limitBytes=48 * gib),
                    expected=self.current, planId='cccccccc-cccc-4ccc-8ccc-cccccccccccc')
        directory = self.updater.state / 'mem-ok'; directory.mkdir()
        with patch.object(service.ContainerUpdater, 'code_root', new_callable=PropertyMock, return_value=release):
            result = host.execute_memory_limit(self.updater, plan, directory)
        self.assertEqual(result['verification'], 'succeeded')
        saved = host.read_json(self.prefix / 'installation/normal.json', os.getuid())
        self.assertEqual(saved['services']['bellteam']['mem_limit'], '48g')

        # Verification mismatch triggers automatic rollback to previous mem_limit.
        bad_plan = dict(target=dict(componentId='container-memory', versionId=self.current['imageId'],
                                    sourceCommit=self.current['sourceCommit'], limitGb=32, limitBytes=32 * gib),
                        expected=self.current, planId='dddddddd-dddd-4ddd-8ddd-dddddddddddd')
        bad_dir = self.updater.state / 'mem-fail'; bad_dir.mkdir()
        with patch.object(service.ContainerUpdater, 'code_root', new_callable=PropertyMock, return_value=release):
            failed = host.execute_memory_limit(self.updater, bad_plan, bad_dir)
        self.assertEqual(failed['verification'], 'failed')
        self.assertEqual(failed['rollback'], 'succeeded')
        restored = host.read_json(self.prefix / 'installation/normal.json', os.getuid())
        self.assertEqual(restored['services']['bellteam']['mem_limit'], '48g')

    def test_bundled_install_dispatches_browser_runtime_to_the_companion_restart(self):
        # Enikk x1: the bundled updater refused browser-runtime, so every restart_companion job failed in its worker.
        (self.prefix / 'vol').mkdir(mode=0o700)
        self.config.update(volumeRoot=str(self.prefix / 'vol'), installRoot=str(self.prefix / 'install'))
        updater = service.ContainerUpdater(self.prefix, self.config, uid=os.getuid(), inspect=lambda: self.current)
        plan = dict(target=dict(componentId='browser-runtime'), expected=self.current, planId='cccccccc-cccc-4ccc-8ccc-cccccccccccc')
        with patch.object(host, 'trusted'), patch.object(host, 'execute_companion_restart', return_value='restarted') as restart:
            self.assertEqual(updater.install(plan, self.prefix), 'restarted')
        restart.assert_called_once_with(updater, plan, self.prefix)
        with self.assertRaises(host.Failure):
            updater.install(dict(plan, target=dict(componentId='module-x')), self.prefix)

    def test_apply_compose_memory_limits_synchronizes_memswap_limit(self):
        gib = 1024 ** 3
        # Raising mem_limit above old memswap_limit (production 20g / 22g -> 48g / 50g).
        svc = {'image': 'sha256:' + 'a' * 64, 'mem_limit': '20g', 'memswap_limit': '22g'}
        host.apply_compose_memory_limits(svc, 48, 48 * gib)
        self.assertEqual(svc['mem_limit'], '48g')
        self.assertEqual(svc['memswap_limit'], '50g')

        # Lowering preserves the +2 GiB swap headroom instead of inflating swap.
        host.apply_compose_memory_limits(svc, 16, 16 * gib)
        self.assertEqual(svc['mem_limit'], '16g')
        self.assertEqual(svc['memswap_limit'], '18g')

        # Integer byte values from `docker compose config --format json` work identically.
        svc_int = {'mem_limit': 20 * gib, 'memswap_limit': 22 * gib}
        host.apply_compose_memory_limits(svc_int, 32, 32 * gib)
        self.assertEqual(svc_int['mem_limit'], '32g')
        self.assertEqual(svc_int['memswap_limit'], '34g')

        # Unlimited (limit_gb=None) removes both mem_limit and memswap_limit.
        host.apply_compose_memory_limits(svc, None, None)
        self.assertNotIn('mem_limit', svc)
        self.assertNotIn('memswap_limit', svc)

        # memswap_limit=-1 is kept for finite limits and removed on unlimited.
        svc_unlim_swap = {'mem_limit': '20g', 'memswap_limit': '-1'}
        host.apply_compose_memory_limits(svc_unlim_swap, 32, 32 * gib)
        self.assertEqual(svc_unlim_swap['memswap_limit'], '-1')
        host.apply_compose_memory_limits(svc_unlim_swap, None, None)
        self.assertNotIn('memswap_limit', svc_unlim_swap)

        # Absent memswap_limit stays absent.
        svc_no_swap = {'mem_limit': '20g'}
        host.apply_compose_memory_limits(svc_no_swap, 32, 32 * gib)
        self.assertEqual(svc_no_swap['mem_limit'], '32g')
        self.assertNotIn('memswap_limit', svc_no_swap)


if __name__ == '__main__':
    unittest.main()
