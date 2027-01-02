import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

spec = importlib.util.spec_from_file_location('preswap', Path(__file__).resolve().parents[1] / 'scripts/preswap-check.py')
preswap = importlib.util.module_from_spec(spec); spec.loader.exec_module(preswap)


class Stub(BaseHTTPRequestHandler):
    def log_message(self, *args): pass

    def answer(self, status, value):
        body = json.dumps(value).encode()
        self.send_response(status); self.send_header('content-length', str(len(body))); self.end_headers(); self.wfile.write(body)

    def do_POST(self):
        state, data = self.server.state, json.loads(self.rfile.read(int(self.headers['content-length'])))
        if self.path == '/api/updates/plans':
            if state.get('starting', 0) > 0: state['starting'] -= 1; return self.answer(503, {'error': 'ENOENT'})
            state['plans'].append(data)
            return self.answer(409, {'error': 'UPDATE_ROLLBACK_UNAVAILABLE'}) if state.get('refuse') else self.answer(200, {'plan': {'planId': 'p1'}})
        if self.path == '/api/updates/operations': return self.answer(202, {'operation': {'requestId': data['requestId'], 'phase': 'pending'}})
        if self.path.startswith('/api/setup/'):
            state['setup'].append(self.path)
            if state['phase'] == 'ready': return self.answer(409, {'error': 'SETUP_DONE'})
            if self.path == '/api/setup/start': state['phase'] = 'ready'
            return self.answer(200, {})
        if self.path == '/api/bots':
            # As the product: a Bot is created whether or not setup was done.
            state['setup'].append('bot')
            return self.answer(201, {'bot': {'id': 'bot-0000000a'}})
        state['sent'] = data['message']; self.answer(200, {'queued': True})

    def do_GET(self):
        state = self.server.state
        if self.path == '/api/updates': return self.answer(200, {'components': state['rows']})
        if self.path == '/api/setup': return self.answer(200, {'phase': state['phase']})
        if self.path.startswith('/api/updates/operations/'):
            phases = state['phases']
            return self.answer(200, {'operation': {'requestId': 'r', 'phase': phases.pop(0) if len(phases) > 1 else phases[0], 'error': {'code': 'X'}}})
        state['reads'] += 1
        items = [{'direction': 'outgoing', 'message': state['sent']}]
        # The seat answers on the third read with the two quoted words joined by a hyphen.
        if state['reads'] >= 3 and state.get('answers', True):
            left, right = state['sent'].split('「')[1].split('」')[0], state['sent'].split('「')[2].split('」')[0]
            items.append({'kind': 'machine_event', 'message': state.get('preamble'), 'machine_event': {'view': 'words', 'text': '%s-%s' % (left, right)}})
        self.answer(200, {'items': items})


class PreswapTest(unittest.TestCase):
    def setUp(self):
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Stub); self.server.state = {'plans': [], 'reads': 0, 'phases': ['completed'], 'setup': [], 'phase': 'select_harness'}
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close); self.addCleanup(self.server.shutdown)
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        Path(self.temp.name, '.env').write_text('BELLTEAM_BIND_IP=127.0.0.1\nBELLTEAM_SERVER_IMAGE=old\n')
        self.lab = preswap.Install(self.temp.name, every=0.01); self.lab.base = 'http://127.0.0.1:%d' % self.server.server_port

    def test_an_operation_passes_only_when_it_ends_completed(self):
        self.server.state['phases'] = ['applying', 'verifying', 'completed']
        self.lab.operate('members')
        self.lab.operate('members', rollback=True)
        self.assertEqual(self.server.state['plans'], [{'scope': 'component', 'componentId': 'members'}, {'scope': 'component', 'componentId': 'members', 'action': 'rollback'}])
        for phase in ('failed', 'unknown'):
            self.server.state['phases'] = ['applying', phase]
            with self.assertRaisesRegex(preswap.Failed, 'ended ' + phase): self.lab.operate('usage')

    def test_a_refused_plan_and_an_operation_that_never_ends_fail(self):
        self.server.state['phases'] = ['applying']
        with self.assertRaisesRegex(preswap.Failed, 'not within 1 s'): self.lab.operate('lattice', seconds=1)
        self.server.state['refuse'] = True
        with self.assertRaisesRegex(preswap.Failed, 'plan refused.*UPDATE_ROLLBACK_UNAVAILABLE'): self.lab.operate('usage', rollback=True)

    def test_the_updater_that_is_still_starting_is_waited_for(self):
        self.server.state['starting'] = 3
        self.lab.operate('members', rollback=True)
        self.assertEqual(len(self.server.state['plans']), 1)

    def test_every_offered_module_is_taken_in_production_order_and_nothing_that_is_not_a_module(self):
        offered = lambda name: {'id': name, 'comparison': {'state': 'update_available'}}
        self.server.state['rows'] = [offered('container'), offered('usage'), offered('notifications'), offered('lattice'), offered('browser-runtime'),
                                     {'id': 'execution', 'comparison': {'state': 'up_to_date'}}, offered('members'), offered('runtime-codex')]
        self.assertEqual(self.lab.offered({'members', 'execution', 'lattice', 'notifications'}), ['members', 'lattice', 'notifications'])

    def test_a_module_that_fell_back_to_builtin_is_reported(self):
        self.server.state['rows'] = [{'id': 'members', 'current': {'digest': 'sha256:aa'}}, {'id': 'memory', 'current': {'digest': 'sha256:builtin'}}]
        self.lab.in_use({'members': 'aa', 'usage': None, 'gone': 'zz'})
        with self.assertRaisesRegex(preswap.Failed, 'memory runs sha256:builtin, production holds sha256:mm'): self.lab.in_use({'members': 'aa', 'memory': 'mm'})

    def test_a_seat_is_made_on_a_fresh_install_and_again_on_one_that_is_set_up(self):
        self.assertEqual(self.lab.seat('codex'), 'bot-0000000a')
        self.assertEqual(self.server.state['setup'], ['/api/setup/harness', '/api/setup/start', 'bot'], 'setup before the seat')
        self.assertEqual(self.lab.seat('codex'), 'bot-0000000a')
        self.assertEqual(self.server.state['setup'][3:], ['bot'], 'no setup call on an install that is set up')

    def test_the_sent_message_is_not_taken_for_the_reply(self):
        self.lab.reply('bot-00000001')
        self.assertGreaterEqual(self.server.state['reads'], 3)
        self.server.state.update(reads=0, answers=False)
        with self.assertRaisesRegex(preswap.Failed, 'reply PRESWAP-'): self.lab.reply('bot-00000001', seconds=1)

    def test_a_preamble_in_the_message_does_not_hide_the_reply_in_the_event_text(self):
        self.server.state['preamble'] = 'The owner asked for only the hyphenated string:'
        self.lab.reply('bot-00000001', seconds=1)

    def test_export_carries_the_records_and_only_the_releases_they_name(self):
        source, target = Path(self.temp.name, 'from'), Path(self.temp.name, 'to')
        for release in ('members/releases/aa', 'members/releases/bb', 'members/releases/old', 'usage/releases/cc', 'memory-code/mm', 'memory-code/old'): (source / release).mkdir(parents=True); (source / release / 'manifest.json').write_text(release)
        (source / 'state').mkdir(); target.mkdir()
        (source / 'state/members-release.json').write_text(json.dumps({'currentVersionId': 'aa', 'previousVersionId': 'bb'}))
        (source / 'state/usage-release.json').write_text(json.dumps({'currentVersionId': 'cc', 'previousVersionId': None}))
        (source / 'state/memory-release.json').write_text(json.dumps({'currentVersionId': 'mm'}))
        (source / 'state/other.json').write_text('{}')
        packed = subprocess.run([sys.executable, '-I', '-c', preswap.PACK.replace("'/v'", repr(str(source)))], check=True, capture_output=True).stdout
        subprocess.run([sys.executable, '-I', '-c', preswap.UNPACK.replace("'/v'", repr(str(target)))], input=packed, check=True)
        Path(self.temp.name, 'state.tar').write_bytes(packed)
        self.assertEqual(preswap.held(str(Path(self.temp.name, 'state.tar'))), {'members': 'aa', 'usage': 'cc', 'memory': 'mm'})
        found = sorted(str(path.relative_to(target)) for path in target.rglob('*') if path.is_file())
        self.assertEqual(found, ['members/releases/aa/manifest.json', 'members/releases/bb/manifest.json', 'memory-code/mm/manifest.json',
                                 'state/members-release.json', 'state/memory-release.json', 'state/usage-release.json', 'usage/releases/cc/manifest.json'])

    def test_the_new_image_must_be_a_digest(self):
        with self.assertRaises(SystemExit) as stopped: preswap.main(['run', '--dir', self.temp.name, '--new-image', 'repo:latest', '--harness', 'codex'])
        self.assertIn('pinned', str(stopped.exception))


if __name__ == '__main__': unittest.main()
