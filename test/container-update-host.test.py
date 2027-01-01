import datetime as dt
from concurrent.futures import ThreadPoolExecutor, TimeoutError
import hashlib
import importlib.util
import json
import os
import subprocess
from pathlib import Path
import tempfile
import threading
import unittest
import uuid
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('host_updater',Path(__file__).resolve().parents[1]/'scripts/container-update-host.py')
module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)

class HostTest(unittest.TestCase):
    def setUp(self):
        # Root ownership is substituted with current UID; no root/systemd/Docker claim.
        self.temp=tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[1]);self.addCleanup(self.temp.cleanup)
        self.prefix=Path(self.temp.name);(self.prefix/'state').mkdir(mode=0o700);(self.prefix/'catalog').mkdir()
        self.current={'containerId':'a'*64,'imageId':'sha256:'+'b'*64,'sourceCommit':'c'*40,'health':'healthy','imageRef':None}
        self.calls=[];self.threads=[];self.release=threading.Event();self.release.set()
        self.config={'platform':{'os':'linux','arch':'amd64'},'projectName':'bellteam'}
        self.updater=module.HostUpdater(self.prefix,self.config,uid=os.getuid(),inspect=lambda:dict(self.current),launcher=self.launch,execute=self.execute)
        self.updater.assert_model_binding=lambda *args,**_:None
        self.catalog=self.make_catalog();self.install_catalog(self.catalog)
        self.addCleanup(self.writable);self.addCleanup(self.join)
    def writable(self):
        for root,_,_ in os.walk(self.prefix):os.chmod(root,0o700)
    def join(self):
        self.release.set();self.updater.wait_launches()
        for thread in self.threads:thread.join(3);self.assertFalse(thread.is_alive())
    def test_same_image_is_planned_only_while_the_siblings_are_not_converged(self):
        self.current['imageRef']='ghcr.io/kitepon/bellteam-server@sha256:'+'e'*64
        self.updater.converged=lambda current:True
        with self.assertRaises(module.Failure) as raised:self.plan()
        self.assertEqual(raised.exception.code,'HOST_UPDATE_ALREADY_CURRENT')
        self.updater.converged=lambda current:False
        self.assertEqual(self.plan()['target']['artifact']['reference'],self.current['imageRef'])
    def test_companion_restart_job_is_admitted_and_reads_back(self):
        # Centi c1: the host rejected the companion job record it had just written (read_job kind whitelist), so every restart was unreadable.
        (self.prefix/'installation').mkdir(mode=0o700)
        module.atomic(self.prefix/'installation/normal.json',{'name':'bellteam','services':{'bellteam':{},'bellteam-browser':{}}})
        identifier='33333333-3333-4333-8333-333333333333'
        view=self.updater.restart_companion({'requestId':identifier})
        self.assertEqual((view['job']['kind'],view['state'],view['target']['componentId']),('companion','queued','browser-runtime'))
        self.assertEqual(self.updater.job(identifier)['kind'],'companion')
        with self.assertRaises(module.Failure) as raised:self.updater.restart_companion({'requestId':'44444444-4444-4444-8444-444444444444'})
        self.assertEqual(raised.exception.code,'HOST_UPDATE_IN_PROGRESS')
    def test_companion_restart_runs_through_the_worker_state_order(self):
        # Enikk x1: execute_companion_restart moved verifying -> downloading, a backwards job transition (409) on every real run.
        (self.prefix/'installation').mkdir(mode=0o700);root=self.prefix/'install';root.mkdir(mode=0o700)
        pin={'image':'ghcr.io/kitepon/bellteam-browser@sha256:'+'d'*64,'mem_limit':'2g','shm_size':'1g'}
        module.atomic(self.prefix/'installation/normal.json',{'name':'bellteam','services':{'bellteam':{},'bellteam-browser':{'image':pin['image']}}})
        self.updater.config.update(installRoot=str(root),docker='docker');self.updater.env={}
        identifier='33333333-3333-4333-8333-333333333333'
        self.updater.restart_companion({'requestId':identifier})
        plan=dict(planId=identifier,expected=dict(self.current));directory=self.prefix/'state/operations'/identifier;directory.mkdir(parents=True,exist_ok=True)
        self.updater.progress(directory,'downloading')  # what worker() does before execute()
        self.updater.inspect_current=lambda:dict(self.current)
        self.updater.command=lambda args,**_:(b'e'*64 if 'ps' in args else (pin['image']+' healthy').encode())
        with patch.object(module,'sidecar_pin',return_value=pin),patch.object(module.subprocess,'run',return_value=module.subprocess.CompletedProcess([],0)):
            outcome=module.execute_companion_restart(self.updater,plan,directory)
        self.assertEqual(outcome['verification'],'succeeded')
        self.assertEqual([row['state'] for row in self.updater.read_job(identifier)['transitions']],['queued','downloading','verifying','swapping'])
    def test_converged_needs_this_updaters_config_for_the_body_and_a_running_module_installer(self):
        self.updater.config.update(workerImage=self.current['imageId'],docker='docker')
        ids=[];self.updater.command=lambda args,**_:('\n'.join(ids)+'\n').encode()
        self.assertFalse(self.updater.converged(self.current))  # module-installer missing after a lost swap
        ids.append('a'*64);self.assertTrue(self.updater.converged(self.current))
        self.updater.config['workerImage']='sha256:'+'f'*64;self.assertFalse(self.updater.converged(self.current))  # updater still on the old image
        self.updater.inspect_current=lambda:dict(self.current)
        self.assertIs(self.updater.capabilities()['converged'],False)  # the offer side reads this
        self.updater.config['workerImage']=self.current['imageId'];self.assertIs(self.updater.capabilities()['converged'],True)
        self.updater.inspect_current=lambda:1/0  # inspect fails: unknown reads as converged, the offer stays as before
        self.assertIs(self.updater.capabilities()['converged'],True)
    def make_catalog(self, seconds=-60, revoked=None):
        now=dt.datetime.now(dt.timezone.utc)
        return {'schema':'bellteam.update-catalog.v1','publishedAt':(now+dt.timedelta(seconds=seconds)).isoformat(),
          'expiresAt':(now+dt.timedelta(days=1)).isoformat(),'revokedCatalogs':revoked or [],'releases':[
          {'componentId':'container','sourceCommit':'d'*40,'versionId':'sha256:'+'e'*64,'platform':self.config['platform'],
           'artifact':{'kind':'oci-index','reference':'ghcr.io/kitepon/bellteam-server@sha256:'+'e'*64},
           'compatibility':{'nodeMajor':26,'parentProtocol':None,'stateSchema':None,'containerUpdate':1},'changes':['Update']} ]}
    def install_catalog(self,catalog):
        raw=json.dumps(catalog).encode();identifier=hashlib.sha256(raw).hexdigest()
        receipt={'schema':'bellteam.update-catalog.verification.v1','catalogSha256':identifier,'catalog':catalog,
         'verification':{'method':'github-oidc-attestation','repositoryId':'1404510084','sourceCommit':'f'*40,'signerCommit':'f'*40,
          'signerWorkflow':'kitepon/BellTeam/.github/workflows/publish-update-catalog.yml'}}
        result=module.accept_catalog(self.updater,raw,receipt);self.digest=result;return result
    def plan(self):
        return self.updater.plan({'planId':str(uuid.uuid4()),'catalogSha256':self.digest,'versionId':'sha256:'+'e'*64})
    def launch(self,identifier):
        self.calls.append(identifier)
        thread=threading.Thread(target=lambda:self.updater.worker(identifier));thread.start();self.threads.append(thread)
    def execute(self,plan,directory):
        self.updater.progress(directory,'verifying')
        self.release.wait(3)
        self.updater.progress(directory,'swapping')
        return {'execution':'succeeded','verification':'succeeded','cleanup':'failed','rollback':'not_needed','observed':self.current,
                'error':'HOST_UPDATE_CLEANUP_FAILED'}
    def test_durable_acceptance_duplicate_same_id_and_separate_completion(self):
        self.release.clear();plan=self.plan();identifier=str(uuid.uuid4())
        args={'requestId':identifier,'planId':plan['planId'],'confirmContainerRestart':True}
        accepted=self.updater.start(args);self.assertEqual(accepted['admission'],'accepted')
        self.assertEqual(self.updater.start(args)['requestId'],identifier);self.assertEqual(self.calls,[identifier])
        with self.assertRaises(module.Failure) as error:self.updater.start({**args,'planId':str(uuid.uuid4())})
        self.assertEqual(error.exception.status,409)
        # New frontend instance sees the same worker/ledger; no reissue on reconnect.
        reconnected=module.HostUpdater(self.prefix,self.config,uid=os.getuid(),inspect=lambda:dict(self.current),launcher=self.launch)
        self.assertEqual(reconnected.get(identifier)['admission'],'accepted')
        self.release.set();self.join()
        result=reconnected.get(identifier);self.assertEqual(result['phase'],'completed');self.assertEqual(result['cleanup'],'failed')
        self.assertNotIn('worker',result)
        with self.assertRaises(FileExistsError):self.updater.worker(identifier)
    def test_restart_confirmation_current_binding_and_parallel_operation(self):
        plan=self.plan();args={'requestId':str(uuid.uuid4()),'planId':plan['planId'],'confirmContainerRestart':False}
        with self.assertRaises(module.Failure):self.updater.start(args)
        self.current['containerId']='b'*64
        with self.assertRaises(module.Failure):self.updater.start({**args,'confirmContainerRestart':True})
        self.current['containerId']='a'*64;self.release.clear()
        self.updater.start({**args,'confirmContainerRestart':True})
        with self.assertRaises(module.Failure) as error:self.updater.start({**args,'requestId':str(uuid.uuid4()),'confirmContainerRestart':True})
        self.assertEqual(error.exception.code,'HOST_UPDATE_IN_PROGRESS')
    def test_slow_launch_is_queued_not_failed_and_the_claim_deadline_starts_when_it_ends(self):
        plan=self.plan();identifier=str(uuid.uuid4());slow=threading.Event()
        self.updater.launcher=lambda request:slow.wait(5)
        args={'requestId':identifier,'planId':plan['planId'],'confirmContainerRestart':True}
        self.assertEqual(self.updater.start(args)['state'],'queued')
        later=module.time.time()+120
        with patch.object(module.time,'time',return_value=later):
            self.assertEqual(self.updater.get(identifier)['state'],'queued')
        with patch.object(module,'stamp',return_value=module.dt.datetime.fromtimestamp(later,module.dt.timezone.utc).isoformat()):
            slow.set();self.updater.wait_launches()
        with patch.object(module.time,'time',return_value=later+29):
            self.assertEqual(self.updater.get(identifier)['state'],'queued')
        with patch.object(module.time,'time',return_value=later+31):
            self.assertEqual(self.updater.get(identifier)['reason']['code'],'HOST_UPDATE_HANDOFF_FAILED')
    def test_handoff_failure_is_durable_and_never_relaunches(self):
        plan=self.plan();identifier=str(uuid.uuid4());calls=[]
        def lost(request):calls.append(request);raise OSError()
        self.updater.launcher=lost
        args={'requestId':identifier,'planId':plan['planId'],'confirmContainerRestart':True}
        for _ in range(2):
            self.updater.start(args);self.updater.wait_launches();result=self.updater.start(args)
            self.assertEqual(result['state'],'failed')
            self.assertEqual(result['reason']['code'],'HOST_UPDATE_HANDOFF_FAILED')
        self.assertEqual(calls,[identifier])
    def test_check_catalog_returns_the_record_even_on_failure_and_serializes_refreshes(self):
        frame=lambda params:{'operation':'checkCatalog','params':params}
        with patch.object(module,'_refresh_catalog',return_value=self.digest):
            record=self.updater.dispatch(frame({}))
        self.assertEqual((record['status'],record['error']),('verified',None))
        with patch.object(module,'_refresh_catalog',side_effect=OSError('offline')):
            record=self.updater.dispatch(frame({}))
        self.assertEqual((record['status'],record['error']),('failed','HOST_UPDATE_PUBLICATION_UNCONFIRMED'))
        with self.assertRaises(module.Failure):self.updater.dispatch(frame({'force':True}))
        running=[];overlap=[]
        def fetch(_):
            running.append(1);overlap.append(len(running));threading.Event().wait(0.05);running.pop();return self.digest
        with patch.object(module,'_refresh_catalog',lambda *a:fetch(a)),ThreadPoolExecutor(3) as pool:
            for result in [pool.submit(self.updater.dispatch,frame({})) for _ in range(3)]:self.assertEqual(result.result(5)['status'],'verified')
        self.assertEqual(max(overlap),1)
    def test_publication_fetch_recovers_cached_release_504_and_keeps_permanent_failures(self):
        import io, contextlib, urllib.error
        url = module.RELEASE_DOWNLOAD + 'updates-20261109T075719Z/catalog.json'
        def reply(body=b'{}'):
            response = io.BytesIO(body); response.status = 200
            return contextlib.nullcontext(response)
        failure = lambda code: urllib.error.HTTPError(url, code, 'x', {}, None)
        class Opener:
            def __init__(self, results): self.results, self.urls = list(results), []
            def open(self, request, timeout): self.urls.append(request.full_url); result = self.results.pop(0); return (_ for _ in ()).throw(result) if isinstance(result, Exception) else result
        sleeps = []
        opener = Opener([failure(504), failure(504), reply(b'catalog')])
        self.assertEqual(module.fetch_publication(opener, url, 100, sleep=sleeps.append), b'catalog')
        self.assertEqual(opener.urls[0], url)
        self.assertTrue(all(u.startswith(url + '?attempt=') for u in opener.urls[1:]) and len(set(opener.urls)) == 3)
        self.assertEqual(sleeps, [2, 4])
        api = 'https://api.github.com/repos/kitepon/BellTeam/releases?per_page=100'
        opener = Opener([urllib.error.URLError('reset'), reply()])
        self.assertEqual(module.fetch_publication(opener, api, 100, sleep=lambda _: None), b'{}')
        self.assertEqual(opener.urls, [api, api])
        opener = Opener([failure(404)])
        with self.assertRaises(urllib.error.HTTPError): module.fetch_publication(opener, url, 100, sleep=sleeps.append)
        self.assertEqual(len(opener.urls), 1)
        with self.assertRaises(Exception): module.fetch_publication(Opener([reply(b'x' * 101)]), url, 100)
        clock = iter([0, 0, module.PUBLICATION_RETRY_WINDOW])
        opener = Opener([failure(504), failure(504)])
        with self.assertRaises(urllib.error.HTTPError): module.fetch_publication(opener, url, 100, sleep=lambda _: None, clock=lambda: next(clock))
        self.assertEqual(len(opener.urls), 2)

    def test_stable_refresh_reads_latest_redirect_and_falls_back_to_release_list(self):
        import urllib.error, email.message
        tag = 'updates-20261111T023152Z'
        def redirect(location):
            headers = email.message.Message(); headers['Location'] = location
            class Opener:
                def open(self, request, timeout):
                    self.url = request.full_url; raise urllib.error.HTTPError(request.full_url, 302, 'Found', headers, None)
            return Opener()
        opener = redirect(module.RELEASE_DOWNLOAD + tag + '/catalog.json')
        self.assertEqual(module.latest_stable_tag(opener), tag)
        self.assertTrue(opener.url.startswith(module.LATEST_CATALOG + '?fresh='))
        for bad in ['https://github.com/other/BellTeam/releases/download/' + tag + '/catalog.json',
                    module.RELEASE_DOWNLOAD + 'v1.0/catalog.json', module.RELEASE_DOWNLOAD + tag + '/x.json', None]:
            with self.assertRaises(module.Failure): module.latest_stable_tag(redirect(bad))
        seen = []
        install = lambda updater, fetch, chosen: seen.append(chosen) or 'id-' + chosen
        rows = [{'draft': False, 'prerelease': False, 'tag_name': 'updates-20261110T000000Z',
                 'assets': [{'name': 'catalog.json'}, {'name': 'catalog.json.sigstore.json'}]}]
        root = patch.object(type(self.updater), 'code_root', Path(__file__).resolve().parents[1]); root.start(); self.addCleanup(root.stop)
        with patch.object(module, 'install_publication', install), patch.object(module, 'latest_stable_tag', return_value=tag), \
             patch.object(module, 'fetch_publication', side_effect=AssertionError('no API on the stable path')), \
             patch.object(module, 'trusted', lambda *a, **k: None):
            self.assertEqual(module._refresh_catalog(self.updater), 'id-' + tag)
        def flaky(updater, fetch, chosen):
            seen.append(chosen)
            if chosen == tag: raise module.Failure('HOST_UPDATE_CATALOG_ROLLBACK', 409)
            return 'id-' + chosen
        with patch.object(module, 'install_publication', flaky), patch.object(module, 'latest_stable_tag', return_value=tag), \
             patch.object(module, 'fetch_publication', return_value=json.dumps(rows).encode()), patch.object(module, 'trusted', lambda *a, **k: None):
            self.assertEqual(module._refresh_catalog(self.updater), 'id-updates-20261110T000000Z')
        self.config['channel'] = 'candidate'
        with patch.object(module, 'install_publication', install), patch.object(module, 'latest_stable_tag', side_effect=AssertionError('candidate never reads Latest')), \
             patch.object(module, 'fetch_publication', return_value=json.dumps(rows).encode()), patch.object(module, 'trusted', lambda *a, **k: None):
            self.assertEqual(module._refresh_catalog(self.updater), 'id-updates-20261110T000000Z')
        self.assertEqual(seen, [tag, tag, 'updates-20261110T000000Z', 'updates-20261110T000000Z'])

    def test_named_catalog_is_held_over_newer_ones_until_a_check_without_a_tag(self):
        frame=lambda params:{'operation':'checkCatalog','params':params}
        tag='updates-20261111T023152Z';tested=self.make_catalog(-600);newest=self.make_catalog(-1);seen=[]
        self.install_catalog(newest);newest_id=self.digest
        def publication(updater,fetch,chosen,named=False):
            seen.append((chosen,named));catalog=tested if chosen==tag else newest
            raw=json.dumps(catalog).encode();identifier=hashlib.sha256(raw).hexdigest()
            receipt={'schema':'bellteam.update-catalog.verification.v1','catalogSha256':identifier,'catalog':catalog,
             'verification':{'method':'github-oidc-attestation','repositoryId':'1404510084','sourceCommit':'f'*40,'signerCommit':'f'*40,
              'signerWorkflow':'kitepon/BellTeam/.github/workflows/publish-update-catalog.yml'}}
            return module.accept_catalog(updater,raw,receipt,named)
        pointer=lambda:json.loads((self.prefix/'catalog/state.json').read_text())['catalogSha256']
        tested_id=hashlib.sha256(json.dumps(tested).encode()).hexdigest()
        with patch.object(module,'install_publication',publication),patch.object(module,'latest_stable_tag',return_value='updates-20261112T000000Z'):
            self.assertEqual(self.updater.dispatch(frame({'tag':tag}))['status'],'verified')
            self.assertEqual(pointer(),tested_id);self.updater.catalog(tested_id)  # the newer release no longer blocks the lookup
            self.assertFalse((self.prefix/'catalog/releases'/newest_id).exists())
            module.refresh_catalog(self.updater)  # the timer keeps the name
            self.assertEqual((pointer(),seen[-1]),(tested_id,(tag,True)))
            self.assertEqual(self.updater.dispatch(frame({}))['status'],'verified')
            self.assertEqual((pointer(),seen[-1][1]),(newest_id,False));self.updater.catalog(newest_id)
            module.refresh_catalog(self.updater);self.assertFalse(seen[-1][1])
        for bad in ['latest','updates-1',None]:
            with self.assertRaises(module.Failure):self.updater.dispatch(frame({'tag':bad}))

    def test_catalog_monotonic_replay_expiry_and_durable_revocation(self):
        first=self.digest
        self.assertEqual(self.install_catalog(self.catalog),first)
        other=dict(self.catalog,revokedCatalogs=['a'*64])
        with self.assertRaises(module.Failure):self.install_catalog(other)
        with self.assertRaises(module.Failure):self.install_catalog(self.make_catalog(-120))
        self.install_catalog(self.make_catalog(-30,['a'*64]))
        self.install_catalog(self.make_catalog(-10,[]))
        state=module.read_json(self.prefix/'catalog/state.json',os.getuid(),module.CATALOG_LIMIT)
        self.assertIn('a'*64,state['revokedCatalogs'])
        with patch.object(module.time,'time',return_value=module.time.time()+2*86400):
            self.assertFalse(self.updater.capabilities()['supported'])
        with patch.object(module.time,'time',return_value=module.time.time()-600):
            self.assertFalse(self.updater.capabilities()['supported'])
    def test_lost_worker_is_failed_and_get_never_launches(self):
        self.release.clear();plan=self.plan();identifier=str(uuid.uuid4())
        self.updater.start({'requestId':identifier,'planId':plan['planId'],'confirmContainerRestart':True})
        path=self.prefix/'state/operations'/identifier/'operation.json'
        # Read and tamper under ledger.lock like every real reader/writer. Wait until the worker has written its last
        # pre-execute record ('applying') and is parked in execute(); tampering earlier is overwritten by that write.
        def read():
            with module.locked(self.updater.state/'ledger.lock',wait=True):return module.read_json(path,os.getuid())
        value=read();until=module.time.monotonic()+2
        while (value['worker'] is None or value.get('phase')!='applying') and module.time.monotonic()<until:
            threading.Event().wait(.001);value=read()
        self.assertIsNotNone(value['worker']);self.assertEqual(value['phase'],'applying')
        value['worker']['pid']=99999999
        with module.locked(self.updater.state/'ledger.lock',wait=True):module.atomic(path,value)
        result=self.updater.get(identifier)
        self.assertEqual(result['phase'],'failed');self.assertEqual(result['execution'],'failed')
        self.assertEqual(self.calls,[identifier])
    def test_get_waits_for_ledger_writer_and_reads_its_completed_record(self):
        identifier=str(uuid.uuid4());directory=self.prefix/'state/operations'/identifier
        directory.mkdir(mode=0o700);path=directory/'operation.json'
        value={'requestId':identifier,'planId':str(uuid.uuid4()),'target':{},'admission':'accepted',
               'phase':'applying','execution':'pending','verification':'pending','error':None,
               'cleanup':'pending','rollback':'not_needed','observed':None,'updatedAt':module.stamp(),
               'worker':{'pid':99999999,'birth':'missing'}}
        module.atomic(path,value)
        module.atomic(self.prefix/'state/jobs'/(identifier+'.json'),dict(schema='bellteam.update-job.v1',jobId=identifier,idempotencyKey=identifier,kind='container',target=dict(catalogSha256='a'*64,moduleId='container',versionId='b'*64),state='queued',reason=None,transitions=[dict(state='queued',atNs=(now:=str(module.time.time_ns())))],updatedAtNs=now))
        entered=threading.Event();actual_locked=module.locked
        def entering_lock(*args,**kwargs):
            entered.set();return actual_locked(*args,**kwargs)
        with ThreadPoolExecutor(max_workers=1) as pool:
            with actual_locked(self.prefix/'state/ledger.lock'):
                with patch.object(module,'locked',side_effect=entering_lock):
                    result=pool.submit(self.updater.get,identifier)
                    self.assertTrue(entered.wait(1))
                    with self.assertRaises(TimeoutError):result.result(timeout=0.05)
                    value.update(phase='completed',execution='succeeded',verification='succeeded',cleanup='succeeded')
                    module.atomic(path,value)
                    job=self.updater.read_job(identifier);job.update(state='ready',updatedAtNs=job['transitions'][0]['atNs']);job['transitions']=[dict(state='ready',atNs=job['updatedAtNs'])]
                    module.atomic(self.prefix/'state/jobs'/(identifier+'.json'),job)
            observed=result.result(timeout=1)
        self.assertEqual(observed['requestId'],identifier)
        self.assertEqual(observed['phase'],'completed')
        self.assertIsNone(observed['error'])
        self.assertEqual(module.read_json(path,os.getuid())['phase'],'completed')
        self.assertEqual(self.calls,[])
    def test_plan_waits_for_a_held_ledger_instead_of_refusing(self):
        entered=threading.Event();actual_locked=module.locked
        def entering_lock(*args,**kwargs):
            entered.set();return actual_locked(*args,**kwargs)
        with ThreadPoolExecutor(max_workers=1) as pool:
            with actual_locked(self.prefix/'state/ledger.lock'):
                with patch.object(module,'locked',side_effect=entering_lock):
                    result=pool.submit(self.plan)
                    self.assertTrue(entered.wait(1))
                    with self.assertRaises(TimeoutError):result.result(timeout=0.05)
            self.assertIn('planId',result.result(timeout=1))
    def executor_fixture(self, fail=False):
        import subprocess
        release=self.prefix/'releases'/('a'*40);(release/'scripts').mkdir(parents=True)
        installation=self.prefix/'installation';installation.mkdir()
        install=self.prefix/'install';install.mkdir()
        self.updater.config.update(release='a'*40,installRoot=str(install),shell='/bin/sh',docker='/usr/bin/docker',python='/usr/bin/python3')
        module.atomic(installation/'normal.json',{'name':'bellteam','services':{'bellteam':{'image':self.current['imageId']}}})
        (release/'scripts/cleanup-deploy-images.py').write_text('# fixture cleanup subprocess is mocked\n')
        script="""#!/bin/sh
set -eu
test -z "${LEAK_NOT_ALLOWED:-}"
saved="$BELLTEAM_INSTALL_DIR/.bellteam-compose.ABC123"
mkdir -p "$saved"
if [ "$1" = --recover ]; then touch "$BELLTEAM_INSTALL_DIR/recovered"; exit 0; fi
cp "$COMPOSE_FILE" "$saved/normal.json"
cp "$BELLTEAM_PREVIOUS_COMPOSE" "$saved/previous-normal.json"
cp "$(dirname "$BELLTEAM_PREVIOUS_COMPOSE")/previous-runtime.json" "$saved/previous-runtime.json"
printf 'saved-compose=%s\\n' "$saved"
[ ! -f "$BELLTEAM_INSTALL_DIR/fail" ] || exit 3
[ ! -f "$BELLTEAM_INSTALL_DIR/state-fail" ] || printf 'aiterm-state-apply=failed\\n'
touch "$BELLTEAM_INSTALL_DIR/applied"
"""
        (release/'install.sh').write_text(script)
        if fail:(install/'fail').touch()
        selected='sha256:'+'f'*64
        def command(args,**options):
            if args[0]==self.updater.config['docker']:
                return selected.encode() if args[1:3]==['image','inspect'] else b''
            raise subprocess.CalledProcessError(1,args)
        self.updater.command=command
        self.updater.progress=lambda *_:None
        self.updater.inspect_current=lambda:dict(self.current) if (install/'recovered').exists() or not (install/'applied').exists() else {
            **self.current,'imageId':selected,'sourceCommit':'d'*40,'containerId':'f'*64}
        return install
    def test_installer_subprocess_cleanup_failure_does_not_rollback_healthy_new_runtime(self):
        install=self.executor_fixture()
        plan=self.plan();directory=self.prefix/'state/fixture-result';directory.mkdir()
        with patch.dict(os.environ,{'LEAK_NOT_ALLOWED':'secret'}):result=module.execute_installer(self.updater,plan,directory)
        self.assertEqual(result['verification'],'succeeded');self.assertEqual(result['cleanup'],'failed')
        self.assertEqual(result['rollback'],'not_needed');self.assertFalse((install/'recovered').exists())
        self.assertEqual(module.read_json(self.prefix/'state/current-runtime.json',os.getuid())['sourceCommit'],'d'*40)
    def flaky_inspect(self,install,failures):
        inspect,calls=self.updater.inspect_current,[]
        def flaky():
            if (install/'applied').exists() and not (install/'recovered').exists() and len(calls)<failures:
                calls.append(1);raise module.Failure('HOST_UPDATE_CURRENT_UNAVAILABLE')
            return inspect()
        self.updater.inspect_current=flaky
    def test_one_transient_inspect_failure_after_the_swap_does_not_roll_back(self):
        install=self.executor_fixture();self.flaky_inspect(install,1)
        directory=self.prefix/'state/fixture-result';directory.mkdir()
        with patch.object(module,'VERIFY_RETRY_SECONDS',0):result=module.execute_installer(self.updater,self.plan(),directory)
        self.assertEqual(result['verification'],'succeeded');self.assertEqual(result['rollback'],'not_needed')
        self.assertFalse((install/'recovered').exists());self.assertIn('attempt 1/3',(directory/'verify.log').read_text())
    def test_inspect_failing_on_every_attempt_still_rolls_back_and_logs_each_attempt(self):
        install=self.executor_fixture();self.flaky_inspect(install,99)
        directory=self.prefix/'state/fixture-result';directory.mkdir()
        with patch.object(module,'VERIFY_RETRY_SECONDS',0):result=module.execute_installer(self.updater,self.plan(),directory)
        self.assertEqual(result['verification'],'failed');self.assertEqual(result['error'],'HOST_UPDATE_VERIFICATION_FAILED')
        self.assertEqual(result['rollback'],'succeeded');self.assertTrue((install/'recovered').exists())
        self.assertEqual(len((directory/'verify.log').read_text().splitlines()),3)
    def test_failed_aiterm_state_step_keeps_the_swap_but_is_not_completed(self):
        install=self.executor_fixture();(install/'state-fail').touch()
        directory=self.prefix/'state/fixture-result';directory.mkdir()
        result=module.execute_installer(self.updater,self.plan(),directory)
        self.assertEqual((result['execution'],result['verification'],result['rollback'],result['error']),
                         ('succeeded','failed','not_needed','HOST_UPDATE_AITERM_STATE_FAILED'))
        self.assertFalse((install/'recovered').exists())
        self.assertEqual(module.read_json(self.prefix/'state/current-runtime.json',os.getuid())['sourceCommit'],'d'*40)
    def test_target_preflight_definite_failure_ends_before_install_and_unknown_proceeds(self):
        install=self.executor_fixture()
        module.atomic(self.prefix/'installation/normal.json',{'name':'bellteam','volumes':{'server-state':{'name':'bellteam-server-state'}},
            'services':{'bellteam':{'image':self.current['imageId'],'volumes':[{'type':'bind','source':'/data','target':'/srv/bellteam'}]}}})
        base,verdict=self.updater.command,{'result':'fail','failures':[{'check':'release','code':'MEMBERS_STATE_INCOMPATIBLE'}],'warnings':[],'report':{}}
        def command(args,**options):
            if '/app/scripts/body-preflight.mjs' in args:return json.dumps(verdict).encode()
            return b'{}' if args[1:3]==['volume','inspect'] else base(args,**options)
        self.updater.command=command
        directory=self.prefix/'state/fixture-result';directory.mkdir()
        result=module.execute_installer(self.updater,self.plan(),directory)
        self.assertEqual((result['error'],result['rollback']),('HOST_UPDATE_PREFLIGHT_FAILED','not_needed'))
        self.assertFalse((install/'applied').exists());self.assertEqual(module.read_json(directory/'preflight.json',os.getuid())['result'],'fail')
        verdict='not json';second=self.prefix/'state/fixture-result-2';second.mkdir()
        self.assertEqual(module.execute_installer(self.updater,self.plan(),second)['verification'],'succeeded')
    def test_writer_preflight_refusal_changes_nothing_and_names_the_container(self):
        install=self.executor_fixture()
        (self.prefix/'releases'/('a'*40)/'install.sh').write_text(
            "#!/bin/sh\necho 'writer-check-detail=container=abc name=other source=/tmp/x'\necho writer-preflight=failed\nexit 1\n")
        directory=self.prefix/'state/fixture-result';directory.mkdir()
        result=module.execute_installer(self.updater,self.plan(),directory)
        self.assertEqual((result['error'],result['rollback'],result['detail']),
                         ('HOST_UPDATE_WRITER_PREFLIGHT_FAILED','not_needed','container=abc name=other source=/tmp/x'))
        self.assertFalse((install/'recovered').exists())
    def sidecar_case(self,cat,pull_fails=False):
        install=self.executor_fixture()
        old={'image':'ghcr.io/kitepon/bellteam-browser@sha256:'+'1'*64,'mem_limit':'4g','shm_size':'1gb'}
        module.atomic(self.prefix/'installation/normal.json',{'name':'bellteam','services':{'bellteam':{'image':self.current['imageId']},'bellteam-browser':dict(old)}})
        base,pulled=self.updater.command,[]
        def command(args,**options):
            if '/usr/local/bin/node' in args and 'run' in args:
                if cat is None:raise module.subprocess.CalledProcessError(75,args)
                if cat=='broken':raise module.subprocess.CalledProcessError(1,args)
                return cat if isinstance(cat,bytes) else json.dumps(cat).encode()
            if args[1]=='pull':
                pulled.append(args[2])
                if pull_fails and 'bellteam-browser' in args[2]:raise subprocess.CalledProcessError(1,args)
            return base(args,**options)
        self.updater.command=command
        directory=self.prefix/'state/fixture-result';directory.mkdir()
        return install,old,pulled,directory
    def test_sidecar_moves_with_the_body_swap_and_stays_when_unavailable_or_invalid(self):
        pin={'schema':'bellteam.browser-sidecar-service.v1','image':'ghcr.io/kitepon/bellteam-browser@sha256:'+'2'*64,'mem_limit':'16g','shm_size':'4gb'}
        install,old,pulled,directory=self.sidecar_case(pin)
        self.assertEqual(module.execute_installer(self.updater,self.plan(),directory)['verification'],'succeeded')
        service=module.read_json(self.prefix/'installation/normal.json',os.getuid())['services']['bellteam-browser']
        self.assertEqual(service,{'image':pin['image'],'mem_limit':'16g','shm_size':'4gb','environment':{'BELLTEAM_BROWSER_IMAGE_DIGEST':pin['image'].split('@')[1]}});self.assertIn(pin['image'],pulled)
        # the previous generation keeps the old sidecar for the recovery run
        previous=module.read_json(next(install.glob('.bellteam-compose.*'))/'previous-normal.json',os.getuid())['services']['bellteam-browser']
        self.assertEqual(previous,old)
        for cat,pull_fails,code in [({**pin,'image':'ghcr.io/evil/x@sha256:'+'2'*64},False,'HOST_UPDATE_SIDECAR_INVALID'),(b'not json',False,'HOST_UPDATE_SIDECAR_INVALID'),
                                    (pin,True,'HOST_UPDATE_SIDECAR_UNAVAILABLE'),('broken',False,'HOST_UPDATE_SIDECAR_UNAVAILABLE')]:
            self.setUp();install,old,pulled,directory=self.sidecar_case(cat,pull_fails)
            with self.assertRaises(module.Failure) as raised:module.execute_installer(self.updater,self.plan(),directory)
            self.assertEqual(raised.exception.code,code);self.assertFalse((install/'applied').exists())
            self.assertEqual(module.read_json(self.prefix/'installation/normal.json',os.getuid())['services']['bellteam-browser'],old)
        self.setUp();install,old,pulled,directory=self.sidecar_case(None)  # an older Body ships no file
        self.assertEqual(module.execute_installer(self.updater,self.plan(),directory)['verification'],'succeeded')
        self.assertEqual(module.read_json(self.prefix/'installation/normal.json',os.getuid())['services']['bellteam-browser'],old)
    def test_same_body_is_planned_again_until_the_installed_sidecar_matches_its_pin(self):
        pin={'schema':'bellteam.browser-sidecar-service.v1','image':'ghcr.io/kitepon/bellteam-browser@sha256:'+'2'*64,'mem_limit':'16g','shm_size':'4gb'}
        old={'image':'ghcr.io/kitepon/bellteam-browser@sha256:'+'1'*64,'mem_limit':'4g','shm_size':'1gb'}
        (self.prefix/'installation').mkdir(mode=0o700)
        write=lambda service:module.atomic(self.prefix/'installation/normal.json',{'name':'bellteam','services':{'bellteam':{'image':self.current['imageId']},**({'bellteam-browser':service} if service else {})}})
        cat=[pin];self.updater.config['docker']='docker'
        def command(args,**options):
            if cat[0] is None:raise module.subprocess.CalledProcessError(75,args)
            return json.dumps(cat[0]).encode()
        self.updater.command=command
        write(old);self.assertFalse(self.updater.sidecar_converged(self.current))   # older updater swapped the Body only
        write({k:pin[k] for k in ('image','mem_limit','shm_size')});self.assertTrue(self.updater.sidecar_converged(self.current))
        # Centi dc656aef: Compose saves the limits as bytes, which must count as the pin's 16g/4gb
        write({'image':pin['image'],'mem_limit':'17179869184','shm_size':'4294967296'});self.assertTrue(self.updater.sidecar_converged(self.current))
        write({'image':pin['image'],'mem_limit':'17179869184','shm_size':'1073741824'});self.assertFalse(self.updater.sidecar_converged(self.current))
        with patch.object(module,'sidecar_definition',return_value=None):
            write(None);self.assertTrue(self.updater.sidecar_converged(self.current))  # no sidecar, the Body ships none
        with patch.object(module,'sidecar_definition',return_value={'service':{}}):
            write(None);self.assertFalse(self.updater.sidecar_converged(self.current)) # no sidecar, the Body ships it: one more run
        write(old);cat[0]=None;self.assertTrue(self.updater.sidecar_converged({**self.current,'imageId':'sha256:'+'9'*64}))  # another Body that ships no pin
        cat[0]=pin;(self.prefix/'installation/normal.json').write_text('x');self.assertTrue(self.updater.sidecar_converged(self.current))  # unreadable normal
    def test_missing_sidecar_is_added_and_never_blocks_a_new_body(self):
        pin={'schema':'bellteam.browser-sidecar-service.v1','image':'ghcr.io/kitepon/bellteam-browser@sha256:'+'2'*64,'mem_limit':'16g','shm_size':'4gb'}
        definition={'service':{'image':'x'},'volumes':{'browser-profiles':{'name':'bellteam_browser-profiles'}},'endpoint':'http://bellteam-browser:7788'}
        self.updater.config['docker']='docker';failing=[False]
        def command(args,**_):
            if failing[0]:raise module.subprocess.CalledProcessError(1,args)
            return b''
        self.updater.command=command
        model=lambda env=None:{'name':'bellteam','volumes':{},'services':{'bellteam':{'environment':env or {}}}}
        with patch.object(module,'sidecar_definition',return_value=definition),patch.object(module,'sidecar_pin',return_value=pin):
            normal=model();module.apply_sidecar(self.updater,'ref',normal)
            self.assertEqual(normal['services']['bellteam-browser']['image'],pin['image'])
            self.assertEqual(normal['services']['bellteam']['environment']['BELLTEAM_BROWSER_SIDECAR'],definition['endpoint'])
            self.assertIn('browser-profiles',normal['volumes'])
            for env in ({'BELLTEAM_BROWSER_SIDECAR':'http://own:1'},['BELLTEAM_BROWSER_SIDECAR=http://own:1']):
                normal=model(env);module.apply_sidecar(self.updater,'ref',normal);self.assertEqual(normal,model(env))  # the operator's own sidecar
            failing[0]=True
            normal=model();module.apply_sidecar(self.updater,'ref',normal);self.assertEqual(normal,model())         # new Body goes on without it
            with self.assertRaises(module.Failure):module.apply_sidecar(self.updater,'ref',model(),converge=True)
    def test_tcp_sidecar_model_is_rewired_to_the_socket_as_one_step(self):
        pin={'schema':'bellteam.browser-sidecar-service.v1','image':'ghcr.io/kitepon/bellteam-browser@sha256:'+'2'*64,'mem_limit':'16g','shm_size':'4gb'}
        mount={'type':'volume','source':'browser-control','target':'/run/bellteam-browser','volume':{'nocopy':True}}
        side_mount={'type':'volume','source':'browser-control','target':'/run/bellteam-browser','volume':{}}
        definition={'service':{'image':'x','environment':{'BELLTEAM_BROWSER_LISTEN':'127.0.0.1:7788'},'volumes':[side_mount]},
                    'volumes':{'browser-control':{'name':'bellteam_browser-control'}},'mount':mount,'endpoint':'/run/bellteam-browser/sidecar.sock'}
        self.updater.config['docker']='docker';self.updater.command=lambda args,**_:b''
        old=lambda endpoint='http://bellteam-browser:7788':{'name':'bellteam','volumes':{},'services':{'bellteam':{'environment':{'BELLTEAM_BROWSER_SIDECAR':endpoint},'volumes':[]},
            'bellteam-browser':{**pin,'environment':{'BELLTEAM_BROWSER_LISTEN':'0.0.0.0:7788'},'tmpfs':['/tmp:exec','/run/bellteam-browser:uid=1002'],'volumes':[]}}}
        (self.prefix/'installation').mkdir(mode=0o700)
        converged=lambda model:(module.atomic(self.prefix/'installation/normal.json',model),self.updater.sidecar_converged(self.current))[1]
        with patch.object(module,'sidecar_definition',return_value=definition),patch.object(module,'sidecar_pin',return_value=pin):
            self.assertFalse(converged(old()))                       # current pin, TCP endpoint, socket Body
            normal=old();module.apply_sidecar(self.updater,'ref',normal)
            body,side=normal['services']['bellteam'],normal['services']['bellteam-browser']
            self.assertEqual((body['environment']['BELLTEAM_BROWSER_SIDECAR'],body['volumes']),(definition['endpoint'],[mount]))
            self.assertEqual((side['environment']['BELLTEAM_BROWSER_LISTEN'],side['tmpfs'],side['volumes']),('127.0.0.1:7788',['/tmp:exec'],[side_mount]))
            self.assertIn('browser-control',normal['volumes']);self.assertTrue(converged(normal))
            own=old('http://own:1');self.assertTrue(converged(own));module.apply_sidecar(self.updater,'ref',own)
            self.assertEqual((own['services']['bellteam']['volumes'],own['services']['bellteam-browser']['environment']['BELLTEAM_BROWSER_LISTEN']),([],'0.0.0.0:7788'))
            half=old(definition['endpoint']);half['volumes']=dict(definition['volumes']);half['services']['bellteam-browser']=json.loads(json.dumps({**pin,**definition['service'],**pin}))
            self.assertFalse(converged(half))                        # old updater's add path: socket endpoint, no Body mount
            module.apply_sidecar(self.updater,'ref',half);self.assertEqual(half['services']['bellteam']['volumes'],[mount]);self.assertTrue(converged(half))
            added={'name':'bellteam','services':{'bellteam':{}}};module.apply_sidecar(self.updater,'ref',added);self.assertTrue(converged(added))
            self.assertEqual((added['services']['bellteam']['environment']['BELLTEAM_BROWSER_SIDECAR'],added['services']['bellteam']['volumes']),(definition['endpoint'],[mount]))
    def test_sidecar_definition_is_read_from_the_shipped_compose(self):
        compose=(Path(__file__).resolve().parent.parent/'distribution/server/compose.yaml').read_bytes()
        self.updater.config.update(docker='docker',projectName='bellteam')
        self.updater.command=lambda args,**_:compose if 'run' in args else subprocess.check_output(args)
        found=module.sidecar_definition(self.updater,'sha256:'+'a'*64)
        self.assertEqual(found['endpoint'],'/run/bellteam-browser/sidecar.sock')
        self.assertEqual(found['mount']['source'],'browser-control')
        self.assertNotIn('driver_opts',found['volumes']['browser-control'])
        self.assertTrue(found['mount']['volume']['nocopy'])
        fresh={'volumes':found['volumes'],'services':{'bellteam':{'environment':{'BELLTEAM_BROWSER_SIDECAR':found['endpoint']},'volumes':[found['mount']]},'bellteam-browser':found['service']}}
        self.assertFalse(module.sidecar_needs_wiring(fresh,found))    # a fresh install of this compose.yaml offers no converge
        self.assertEqual(found['volumes']['browser-profiles']['name'],'bellteam_browser-profiles')
        self.assertIn('bellteam-browser@sha256:',found['service']['image'])
    def test_sidecar_pin_reads_an_image_id_once_and_keeps_no_failure(self):
        runs=[];self.updater.config['docker']='docker'
        answers=[module.subprocess.CalledProcessError(1,'docker'),module.subprocess.CalledProcessError(75,'docker')]
        def command(args,**_):
            runs.append(args);raise answers.pop(0)
        self.updater.command=command;ref='sha256:'+'d'*64
        with self.assertRaises(module.Failure):module.sidecar_pin(self.updater,ref)
        self.assertIsNone(module.sidecar_pin(self.updater,ref));self.assertIsNone(module.sidecar_pin(self.updater,ref))
        self.assertEqual(len(runs),2)
    def test_shipped_sidecar_pin_matches_the_compose_limits(self):
        pin=json.loads((Path(__file__).resolve().parent.parent/'scripts/browser-sidecar-service.json').read_text())
        compose=(Path(__file__).resolve().parent.parent/'distribution/server/compose.yaml').read_text()
        self.assertTrue(module.SIDECAR_IMAGE.fullmatch(pin['image']))
        # Centi 41842efe: the Body image is packaged from this allowlist; an unlisted file never reaches the image.
        self.assertIn("'scripts/browser-sidecar-service.json'",(Path(__file__).resolve().parent.parent/'scripts/package-server.mjs').read_text())
        self.assertIn('mem_limit: '+pin['mem_limit']+' ',compose+' ');self.assertIn('shm_size: '+pin['shm_size']+'\n',compose)
    def test_body_change_during_preflight_applies_no_stale_plan(self):
        install=self.executor_fixture()
        module.atomic(self.prefix/'installation/normal.json',{'name':'bellteam','volumes':{'server-state':{'name':'bellteam-server-state'}},
            'services':{'bellteam':{'image':self.current['imageId'],'volumes':[{'type':'bind','source':'/data','target':'/srv/bellteam'}]}}})
        base,inspect=self.updater.command,self.updater.inspect_current
        changed={**self.current,'containerId':'e'*64}
        def command(args,**options):
            if '/app/scripts/body-preflight.mjs' in args:
                self.updater.inspect_current=lambda:dict(changed)  # the body was replaced while the preflight ran
                return json.dumps({'result':'pass','failures':[],'warnings':[],'report':{}}).encode()
            return b'{}' if args[1:3]==['volume','inspect'] else base(args,**options)
        self.updater.command=command
        directory=self.prefix/'state/fixture-result';directory.mkdir()
        with self.assertRaises(module.Failure) as raised:module.execute_installer(self.updater,self.plan(),directory)
        self.assertEqual(raised.exception.code,'HOST_UPDATE_CURRENT_CHANGED');self.assertFalse((install/'applied').exists())
    def test_installer_failure_uses_existing_recover_and_verifies_old_image_source(self):
        install=self.executor_fixture(fail=True)
        plan=self.plan();directory=self.prefix/'state/fixture-result';directory.mkdir()
        result=module.execute_installer(self.updater,plan,directory)
        self.assertEqual(result['execution'],'failed');self.assertEqual(result['verification'],'failed')
        self.assertEqual(result['rollback'],'succeeded');self.assertTrue((install/'recovered').exists())
    def test_installer_failure_keeps_failed_body_state_and_log_before_recover(self):
        install=self.executor_fixture(fail=True);calls=[];plain=self.updater.command
        def command(args,**options):
            calls.append((args,options))
            if args[1:3]==['ps','-a']:return ('c'*64+'\n').encode()
            if args[1:3]==['container','inspect']:return b'status=restarting exit=13 oom=false restarts=3 started=s finished=f\n'
            if args[1]=='logs':return b'{"code":"MODULE_LIFECYCLE_STATE","component":"usage","state":"backoff"}\nWarning: Detected unsettled top-level await\n'
            return plain(args,**options)
        self.updater.command=command
        plan=self.plan();directory=self.prefix/'state/fixture-result';directory.mkdir()
        result=module.execute_installer(self.updater,plan,directory)
        self.assertEqual(result['rollback'],'succeeded')
        note=directory/'failed-body.log';text=note.read_text()
        self.assertIn('exit=13',text);self.assertIn('unsettled top-level await',text);self.assertEqual(note.stat().st_mode&0o777,0o600)
        self.assertTrue(any(options.get('merge_stderr') for args,options in calls if args[1]=='logs'))
    def test_separate_process_worker_survives_frontend_recreation_and_returns_same_request(self):
        import subprocess,sys
        code=self.prefix/'fixture-worker.py'
        code.write_text("import importlib.util,sys,os,time\nfrom pathlib import Path\n"+
          "s=importlib.util.spec_from_file_location('worker',"+repr(str(Path(module.__file__)))+");m=importlib.util.module_from_spec(s);s.loader.exec_module(m)\n"+
          "p=Path(sys.argv[1]);config="+repr(self.config)+"\n"+
          "def execute(plan,directory):\n u.progress(directory,'verifying')\n while not (p/'release-worker').exists():time.sleep(.01)\n u.progress(directory,'swapping')\n return dict(execution='succeeded',verification='succeeded',cleanup='succeeded',rollback='not_needed',observed=None,error=None)\n"+
          "u=m.HostUpdater(p,config,uid=os.getuid(),inspect=lambda:"+repr(self.current)+",execute=execute);u.assert_model_binding=lambda *args,**_:None;u.worker(sys.argv[2])\n")
        processes=[]
        def launch(identifier):processes.append(subprocess.Popen([sys.executable,'-I',str(code),str(self.prefix),identifier],start_new_session=True))
        self.updater.launcher=launch
        identifier=str(uuid.uuid4());plan=self.plan()
        try:
            accepted=self.updater.start({'requestId':identifier,'planId':plan['planId'],'confirmContainerRestart':True})
            self.assertEqual(accepted['admission'],'accepted')
            replacement=module.HostUpdater(self.prefix,self.config,uid=os.getuid(),inspect=lambda:self.current)
            self.assertEqual(replacement.get(identifier)['requestId'],identifier)
            (self.prefix/'release-worker').touch();self.assertEqual(processes[0].wait(timeout=3),0)
            self.assertEqual(replacement.get(identifier)['phase'],'completed')
            self.assertNotEqual(processes[0].pid,os.getpid())
        finally:
            for process in processes:
                if process.poll() is None:process.kill();process.wait()
    def test_verified_new_catalog_without_activation_blocks_plans_until_commit_repair(self):
        candidate=self.make_catalog(-20,['a'*64])
        original=module.atomic
        def fail_state(path,value,limit=module.LIMIT):
            if Path(path)==self.prefix/'catalog/state.json':raise OSError('simulated disk failure')
            return original(path,value,limit)
        with patch.object(module,'atomic',side_effect=fail_state):
            with self.assertRaises(OSError):self.install_catalog(candidate)
        self.assertFalse(self.updater.capabilities()['supported'])
        self.install_catalog(candidate)
        self.assertTrue(self.updater.capabilities()['supported'])
    def test_superseded_catalogs_are_pruned_and_each_release_is_read_once(self):
        releases=self.prefix/'catalog/releases';first=self.digest
        runtime=self.prefix/'catalog/runtime';runtime.mkdir()
        (runtime/(first+'.json')).write_text('{}')
        for seconds in range(-50,-40):self.install_catalog(self.make_catalog(seconds))
        self.assertEqual(len(list(releases.iterdir())),module.CATALOG_KEEP)
        self.assertFalse((releases/first).exists());self.assertFalse((runtime/(first+'.json')).exists())
        self.updater.catalog(self.digest)
        read=[];original=module.read_json
        def spy(path,*args,**kwargs):
            read.append(Path(path));return original(path,*args,**kwargs)
        with patch.object(module,'read_json',side_effect=spy):self.updater.catalog(self.digest)
        self.assertEqual([p.parent.name for p in read if p.name=='installation.json'],[self.digest])
        with patch.object(module,'atomic',side_effect=OSError('simulated disk failure')):
            with self.assertRaises(OSError):self.install_catalog(self.make_catalog(-20))
        with self.assertRaises(module.Failure) as raised:self.updater.catalog(self.digest)
        self.assertEqual(raised.exception.code,'HOST_UPDATE_CATALOG_COMMIT_INCOMPLETE')

    def test_current_storage_model_must_match_actual_bind_volume_and_subpath(self):
        normal={'services':{'bellteam':{'volumes':[{'type':'bind','source':'/fixed/data','target':'/srv/bellteam'},
          {'type':'volume','source':'state','target':'/srv/bellteam/state','volume':{'nocopy':True,'subpath':'state'}}]}},'volumes':{'state':{'name':'fixed-state'}}}
        mounts=[{'Type':'bind','Source':'/fixed/data','Destination':'/srv/bellteam','RW':True},
          {'Type':'volume','Name':'fixed-state','Destination':'/srv/bellteam/state','RW':True}]
        specs=[{'Source':'fixed-state','Target':'/srv/bellteam/state','ReadOnly':False,'VolumeOptions':{'NoCopy':True,'Subpath':'state'}}]
        module.verify_model_mounts(normal,mounts,specs)
        mounts[0]['Source']='/foreign/data'
        with self.assertRaises(module.Failure):module.verify_model_mounts(normal,mounts,specs)
        mounts[0]['Source']='/fixed/data';specs[0]['VolumeOptions']['Subpath']='rooms'
        with self.assertRaises(module.Failure):module.verify_model_mounts(normal,mounts,specs)
    def test_new_bind_is_admitted_only_without_overlap_and_only_at_admission(self):
        normal={'services':{'bellteam':{'volumes':[{'type':'bind','source':'/fixed/data','target':'/srv/bellteam'},
          {'type':'bind','source':'/run/creds','target':'/run/creds','bind':{'propagation':'rslave','create_host_path':True}}]}}}
        mounts=[{'Type':'bind','Source':'/fixed/data','Destination':'/srv/bellteam','RW':True}]
        module.verify_model_mounts(normal,mounts,[],True)
        with self.assertRaises(module.Failure):module.verify_model_mounts(normal,mounts,[])
        for target in ['/srv/bellteam/creds','/srv','/srv/bellteam/','//srv','///srv/bellteam/creds']:
            normal['services']['bellteam']['volumes'][1]['target']=target
            with self.assertRaises(module.Failure):module.verify_model_mounts(normal,mounts,[],True)
        normal['services']['bellteam']['volumes'][1].update(target='/srv/bellteam-creds')
        module.verify_model_mounts(normal,mounts,[],True)
        normal['services']['bellteam']['volumes'][1].update(type='volume',source='creds')
        with self.assertRaises(module.Failure):module.verify_model_mounts(normal,mounts,[],True)
        mounts[0]['Source']='/foreign/data';normal['services']['bellteam']['volumes'].pop()
        with self.assertRaises(module.Failure):module.verify_model_mounts(normal,mounts,[],True)
    def test_verifier_isolated_sibling_import_and_publisher_argv(self):
        import sys
        scripts=self.prefix/'releases'/('a'*40)/'scripts';scripts.mkdir(parents=True)
        (scripts/'fixture_receipt.py').write_text('marker=True\n')
        catalog_path=self.prefix/'unsigned.json';catalog_path.write_text(json.dumps(self.make_catalog(seconds=-30)))
        bundle=self.prefix/'unsigned.bundle';bundle.write_text('{}')
        (scripts/'verify-update-catalog.py').write_text(
          "import fixture_receipt,sys,json,hashlib\nfrom pathlib import Path\n"
          "assert fixture_receipt.marker and sys.flags.isolated and sys.argv[1]=='--publisher'\n"
          "raw=Path(sys.argv[2]).read_bytes();value=json.loads(raw)\n"
          "print(json.dumps(dict(schema='bellteam.update-catalog.verification.v1',catalogSha256=hashlib.sha256(raw).hexdigest(),catalog=value,verification=dict(method='github-oidc-attestation',repositoryId='1404510084',sourceCommit='f'*40,signerCommit='f'*40,signerWorkflow='kitepon/BellTeam/.github/workflows/publish-update-catalog.yml'))))\n")
        self.updater.config.update(release='a'*40,python=sys.executable)
        result=module.verify_and_install_catalog(self.updater,catalog_path,bundle)
        self.assertEqual(result,hashlib.sha256(catalog_path.read_bytes()).hexdigest())

    def test_members_catalog_selection_keeps_exact_state_compatibility(self):
        catalog=self.make_catalog(seconds=-30)
        state=dict(botProfileSchema='bellteam.bot.v9',jobTitlesSchema='bellteam.job-titles.v1',scheduleSchema='bellteam.schedule.v1',ownerProfileSchema='bellteam.owner-profile.v1',deletionReceiptSchema='bellteam.bot-deletion.v1',userRulesEncoding='utf8',initializedMarker='.initialized')
        url='https://github.com/kitepon/BellTeam/releases/download/updates-20261103T000000Z/members-'+('b'*40)+'-linux-amd64.tar.gz'
        release=dict(componentId='members',sourceCommit='b'*40,versionId='f'*64,platform=self.config['platform'],changes=[],
          compatibility=dict(nodeMajor=26,parentProtocol=1,stateSchema=None,containerUpdate=None,stateCompatibility=state),
          artifact=dict(kind='archive',archive=dict(url=url,sha256='f'*64,bytes=42),bundle=dict(url=url+'.sigstore.json',sha256='a'*64,bytes=24),signerCommit='c'*40))
        catalog['releases'].append(release);self.install_catalog(catalog)
        selected=self.updater.dispatch(dict(operation='catalog',params=dict(componentId='members')))
        self.assertEqual(selected['release'],release)
        with self.assertRaises(module.Failure):self.updater.dispatch(dict(operation='catalog',params=dict(componentId='arbitrary')))

    def runtime_catalog(self, compatibility=None):
        catalog=self.make_catalog(seconds=-30)
        url='https://github.com/kitepon/BellTeam/releases/download/updates-20261108T000000Z/runtime-codex-'+('b'*40)+'-linux-amd64.tar.gz'
        release=dict(componentId='runtime-codex',sourceCommit='b'*40,versionId='f'*64,platform=self.config['platform'],changes=[],
          compatibility=compatibility or dict(runtimeProtocol=1,nodeMajor=26,libc='glibc'),
          artifact=dict(kind='archive',archive=dict(url=url,sha256='f'*64,bytes=42),bundle=dict(url=url+'.sigstore.json',sha256='a'*64,bytes=24),signerCommit='c'*40))
        self.install_catalog(catalog)
        runtime={'schema':'bellteam.runtime-catalog.v1','catalogSha256':self.digest,'releases':[release]}
        raw=json.dumps(runtime).encode()
        receipt={'schema':'bellteam.runtime-catalog.verification.v1','runtimeCatalogSha256':hashlib.sha256(raw).hexdigest(),'runtimeCatalog':runtime,
         'verification':{'method':'github-oidc-attestation','repositoryId':'1404510084','sourceCommit':'f'*40,'signerCommit':'f'*40,
          'signerWorkflow':'kitepon/BellTeam/.github/workflows/publish-update-catalog.yml'}}
        module.accept_runtime_catalog(self.updater,raw,receipt,self.digest);return release

    def test_runtime_catalog_is_bound_to_its_main_catalog_and_released_readers_never_see_runtime_rows(self):
        release=self.runtime_catalog()
        self.assertNotIn('runtime-codex',[row['componentId'] for row in self.updater.catalog(self.digest)['releases']])
        self.assertEqual(self.updater.dispatch(dict(operation='catalog',params=dict(componentId='runtime-codex')))['release'],release)
        raw=json.dumps({'schema':'bellteam.runtime-catalog.v1','catalogSha256':'0'*64,'releases':[]}).encode()
        with self.assertRaises(module.Failure):
            module.accept_runtime_catalog(self.updater,raw,{'schema':'bellteam.runtime-catalog.verification.v1','runtimeCatalogSha256':hashlib.sha256(raw).hexdigest(),
              'runtimeCatalog':json.loads(raw),'verification':{}},self.digest)

    def test_runtime_job_is_restart_free_and_ready_after_its_own_commit(self):
        release=self.runtime_catalog()
        plan=self.updater.plan({'planId':str(uuid.uuid4()),'catalogSha256':self.digest,'componentId':'runtime-codex','versionId':'f'*64})
        self.assertEqual((plan['target'],plan['impact']),(release,{'containerRestart':False}))
        with self.assertRaises(module.Failure):
            self.updater.start({'requestId':str(uuid.uuid4()),'planId':plan['planId'],'confirmContainerRestart':True})
        request=str(uuid.uuid4())
        self.updater.start({'requestId':request,'planId':plan['planId'],'confirmContainerRestart':False});self.join()
        job=self.updater.job(request)
        self.assertEqual((job['kind'],job['target']['moduleId'],job['state']),('runtime','runtime-codex','ready'))
        self.assertEqual([row['state'] for row in job['transitions']],['queued','downloading','verifying','swapping','ready'])
        self.assertEqual(module.read_json(self.prefix/'state/runtime-current.json',os.getuid())['current'],request)
        with self.assertRaises(module.Failure):
            self.updater.admit_job({'jobId':str(uuid.uuid4()),'idempotencyKey':'k','kind':'module','target':{'catalogSha256':self.digest,'moduleId':'runtime-codex','versionId':'f'*64}})

    def test_parent_closes_only_a_runtime_job_the_worker_never_accepted(self):
        self.runtime_catalog()
        reason={'code':'UPDATE_PARENT_INTERRUPTED','message':'m'}
        job=str(uuid.uuid4())
        self.updater.admit_job({'jobId':job,'idempotencyKey':'k','kind':'runtime','target':{'catalogSha256':self.digest,'moduleId':'runtime-codex','versionId':'f'*64}})
        self.assertEqual(self.updater.update_job({'jobId':job,'state':'failed','reason':reason})['state'],'failed')
        plan=self.updater.plan({'planId':str(uuid.uuid4()),'catalogSha256':self.digest,'componentId':'runtime-codex','versionId':'f'*64})
        request=str(uuid.uuid4())
        self.updater.start({'requestId':request,'planId':plan['planId'],'confirmContainerRestart':False});self.join()
        with self.assertRaises(module.Failure):self.updater.update_job({'jobId':request,'state':'failed','reason':reason})

    def test_runtime_aiterm_mcp_is_refused_before_any_staging(self):
        self.runtime_catalog()
        with self.assertRaises(module.Failure) as refused:
            self.updater.plan({'planId':str(uuid.uuid4()),'catalogSha256':self.digest,'componentId':'runtime-aiterm-mcp','versionId':'f'*64})
        self.assertEqual((refused.exception.code,refused.exception.status),('RUNTIME_COHABITATION_UNSUPPORTED',409))

    def test_runtime_rows_need_the_exact_runtime_contract(self):
        self.runtime_catalog(dict(runtimeProtocol=2,nodeMajor=26,libc='glibc'))
        with self.assertRaises(module.Failure):
            self.updater.plan({'planId':str(uuid.uuid4()),'catalogSha256':self.digest,'componentId':'runtime-codex','versionId':'f'*64})
        module.atomic(self.prefix/'catalog/runtime'/(self.digest+'.json'),{'schema':'bellteam.runtime-catalog.verification.v1'})
        with self.assertRaises(module.Failure) as error:module.runtime_rows(self.updater,self.digest)
        self.assertEqual(error.exception.code,'HOST_UPDATE_CATALOG_UNTRUSTED')

    def test_lost_runtime_worker_in_swapping_completes_only_if_its_generation_was_committed(self):
        self.runtime_catalog()
        for committed,expected in [(True,'ready'),(False,'failed')]:
            plan=self.updater.plan({'planId':str(uuid.uuid4()),'catalogSha256':self.digest,'componentId':'runtime-codex','versionId':'f'*64})
            request=str(uuid.uuid4())
            self.updater.launcher=lambda identifier:None
            self.updater.start({'requestId':request,'planId':plan['planId'],'confirmContainerRestart':False});self.updater.wait_launches()
            directory=self.prefix/'state/operations'/request
            with module.locked(self.prefix/'state/ledger.lock',wait=True):
                for state in ['downloading','verifying','swapping']:self.updater.set_job(request,state)
                value=module.read_json(directory/'operation.json',os.getuid());value.update(worker={'pid':1,'birth':'gone'},phase='applying')
                module.atomic(directory/'operation.json',value)
            self.updater.runtime_committed=lambda identifier,c=committed:c
            self.assertEqual(self.updater.job(request)['state'],expected)

    def test_argument_and_root_path_boundaries(self):
        for value in [None, [], {}, 1]:
            with self.assertRaises(module.Failure) as error:
                self.updater.dispatch({'operation':'catalog','params':{'componentId':value}})
            self.assertEqual(error.exception.status,400)
        for raw in [b'{"a":NaN}',b'{"a":Infinity}']:
            with self.assertRaises(module.Failure):module.decode(raw)
        for frame in [{'operation':'shell','params':{}},{'operation':'start','params':{'path':'/tmp/x'}},{'operation':'capabilities','params':{},'env':{}}]:
            with self.assertRaises(module.Failure):self.updater.dispatch(frame)
        with self.assertRaises(module.Failure):module.decode(b'{"x":1,"x":2}')
        with self.assertRaises(module.Failure):self.updater.plan({'planId':str(uuid.uuid4()),'catalogSha256':self.digest,'versionId':'latest'})
        path=self.prefix/'catalog/state.json';path.unlink();path.symlink_to(self.prefix/'missing')
        with self.assertRaises(module.Failure):module.read_json(path,os.getuid())

if __name__=='__main__':unittest.main()
