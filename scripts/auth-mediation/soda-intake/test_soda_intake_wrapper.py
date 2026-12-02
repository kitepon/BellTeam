"""Fixture tests of the signed-body wrapper: pinned bytes, fixed constants, the call allow-list, STATE_DIR, and one full issue through the guard. No network, no real credential."""
import base64, io, json, os, shutil, subprocess, sys, tempfile, unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent))
import soda_intake_wrapper as w
import soda_intake_issuer as s
from deploy import cloudflare as books

HERE = Path(__file__).parent
KD = tempfile.mkdtemp()
subprocess.run(['openssl', 'genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:3072', '-out', KD + '/priv.pem'], check=True, capture_output=True)
subprocess.run(['openssl', 'pkey', '-in', KD + '/priv.pem', '-pubout', '-out', KD + '/pub.pem'], check=True, capture_output=True)
REQ = json.dumps({'action': 'issue', 'recipient_public_key': open(KD + '/pub.pem').read()})
OWNER = {'allowed_email': 'owner@example.invalid'}
SETTINGS = {'account_id': w.ACCOUNT, 'hostname': w.HOSTNAME, **OWNER}
BASELINE = books.policies_for(SETTINGS, {'id': w.AGENT_TOKEN}, {'id': w.DEVELOPER_TOKEN})
NEW = '11111111-2222-3333-4444-555555555555'


def unseal(b64):
    return subprocess.run(['openssl', 'pkeyutl', '-decrypt', '-inkey', KD + '/priv.pem', '-pkeyopt', 'rsa_padding_mode:oaep', '-pkeyopt', 'rsa_oaep_md:sha256',
                           '-pkeyopt', 'rsa_mgf1_md:sha256'], input=base64.b64decode(b64), capture_output=True, check=True).stdout.decode()


class Fake:
    """Cloudflare with the real account and app ids; lists are served 50 per page."""
    def __init__(self, tokens=(), policies=None, apps=None):
        self.calls, self.tokens, self.policies = [], list(tokens), list(BASELINE if policies is None else policies)
        self.apps = apps if apps is not None else [{'id': w.APP, 'name': 'Kitepon Books', 'domain': w.HOSTNAME}]

    def page(self, items, path):
        q = dict(p.split('=') for p in path.split('?', 1)[1].split('&')) if '?' in path else {}
        n, i = int(q.get('per_page', 50)), int(q.get('page', 1))
        return items[(i - 1) * n:i * n]

    def api(self, path, method='GET', body=None):
        self.calls.append((method, path))
        route = path.split('?')[0]
        if route.endswith('/access/apps'):
            return self.page(self.apps, path)
        if route.endswith('/policies') and method == 'GET':
            return self.page(self.policies, path)
        if route.endswith('/policies') and method == 'POST':
            self.policies = self.policies + [body]
            return body
        if route.endswith('/service_tokens') and method == 'POST':
            return {'id': NEW, 'client_id': 'cid', 'client_secret': 'SECRET-VALUE', 'name': body['name']}
        if route.endswith('/service_tokens'):
            return self.page([{'name': n} for n in self.tokens], path)
        return {}


def drive(cf, lines, folder=None, wait=0.3):
    folder = folder or Path(tempfile.mkdtemp())
    assert w.seed_state(folder)
    r, wfd = os.pipe()
    os.write(wfd, ''.join(l + '\n' for l in lines).encode())
    out = io.StringIO()
    g = w.Guarded(cf)
    code = s.run(books, g, SETTINGS, folder, s.Lines(r), out, stored_wait=wait, first_wait=wait)
    return code, [json.loads(x) for x in out.getvalue().splitlines()], g


class T(unittest.TestCase):
    def test_pinned_bytes_match_and_a_changed_byte_refuses(self):
        self.assertTrue(w.pinned_ok())
        copy = Path(tempfile.mkdtemp()) / 'b'
        shutil.copytree(HERE, copy, ignore=shutil.ignore_patterns('__pycache__'))
        (copy / 'deploy' / 'cloudflare.py').write_text((copy / 'deploy' / 'cloudflare.py').read_text() + '\n# x\n')
        r = subprocess.run([sys.executable, str(copy / 'soda_intake_wrapper.py')], capture_output=True, text=True, env={'PATH': os.environ['PATH']})
        self.assertEqual((r.returncode, json.loads(r.stdout)), (1, {'status': 'code_not_pinned'}))

    def test_missing_credential_owner_or_state_stops_before_any_call(self):
        env = {'PATH': os.environ['PATH']}
        for extra, status in [({}, 'credential_missing'), ({'CF_AUTH_KEY': 'k', 'CF_AUTH_EMAIL': 'e@x.y', 'SODA_OWNER_EMAIL': 'bad'}, 'credential_missing'),
                              ({'CF_AUTH_KEY': 'k', 'CF_AUTH_EMAIL': 'e@x.y', 'SODA_OWNER_EMAIL': 'o@x.y'}, 'state_missing'),
                              ({'CF_AUTH_KEY': 'k', 'CF_AUTH_EMAIL': 'e@x.y', 'SODA_OWNER_EMAIL': 'o@x.y', 'STATE_DIR': '/nonexistent'}, 'state_missing')]:
            r = subprocess.run([sys.executable, str(HERE / 'soda_intake_wrapper.py')], capture_output=True, text=True, env={**env, **extra})
            self.assertEqual((r.returncode, json.loads(r.stdout)), (1, {'status': status}), extra)

    def test_state_is_seeded_from_constants_and_a_different_id_is_refused(self):
        f = Path(tempfile.mkdtemp())
        self.assertTrue(w.seed_state(f))
        self.assertEqual(json.loads((f / 'service-token.json').read_text()), {'id': w.AGENT_TOKEN})
        (f / 'developer-service-token.json').write_text(json.dumps({'id': 'other'}))
        self.assertFalse(w.seed_state(f))

    def test_guard_allows_only_the_fixed_calls(self):
        a, b = '/accounts/%s/access' % w.ACCOUNT, '/accounts/other/access'
        g = w.Guarded(Fake())
        for path in [a + '/apps?per_page=50&page=2', a + '/apps/' + w.APP + '/policies', a + '/service_tokens?per_page=50&page=1', a + '/service_tokens/' + w.AGENT_TOKEN]:
            g.api(path)
        bad = [('GET', b + '/apps'), ('GET', a + '/apps/other/policies'), ('GET', a + '/service_tokens?name=x'), ('GET', a + '/service_tokens/not-a-uuid'), ('GET', a + '/access_groups'),
               ('PUT', a + '/apps/' + w.APP), ('PATCH', a + '/apps/' + w.APP + '/policies'), ('DELETE', a + '/service_tokens/' + w.AGENT_TOKEN), ('DELETE', a + '/apps/' + w.APP)]
        for method, path in bad:
            with self.assertRaises(RuntimeError, msg=(method, path)):
                g.api(path, method)
        for body in [{'name': 'x', 'duration': '8760h'}, {'name': w.NAME, 'duration': '1h'}, {'name': w.NAME, 'duration': '8760h', 'x': 1}]:
            with self.assertRaises(RuntimeError):
                g.api(a + '/service_tokens', 'POST', body)
        policy = {'name': w.NAME, 'decision': 'non_identity', 'precedence': 4, 'include': [{'service_token': {'token_id': NEW}}], 'exclude': [], 'require': []}
        with self.assertRaises(RuntimeError):  # no policy and no delete before this run made its token
            g.api(a + '/apps/' + w.APP + '/policies', 'POST', policy)
        with self.assertRaises(RuntimeError):
            g.api(a + '/service_tokens/' + NEW, 'DELETE')
        self.assertEqual(g.api(a + '/service_tokens', 'POST', {'name': w.NAME, 'duration': '8760h'})['id'], NEW)
        with self.assertRaises(RuntimeError):  # only one token per run
            g.api(a + '/service_tokens', 'POST', {'name': w.NAME, 'duration': '8760h'})
        for wrong in [{**policy, 'precedence': 5}, {**policy, 'include': [{'service_token': {'token_id': w.AGENT_TOKEN}}]}, {**policy, 'decision': 'allow'}, {**policy, 'exclude': [{'x': 1}]}]:
            with self.assertRaises(RuntimeError):
                g.api(a + '/apps/' + w.APP + '/policies', 'POST', wrong)
        with self.assertRaises(RuntimeError):  # not another token
            g.api(a + '/service_tokens/' + w.AGENT_TOKEN, 'DELETE')
        g.api(a + '/apps/' + w.APP + '/policies', 'POST', policy)
        g.api(a + '/service_tokens/' + NEW, 'DELETE')

    def test_full_issue_through_the_guard_uses_only_allowed_calls(self):
        cf = Fake()
        code, out, g = drive(cf, [REQ, json.dumps({'stored': True})])
        self.assertEqual((code, out[1]), (0, {'status': 'activated', 'token_id': NEW, 'client_id': 'cid'}))
        self.assertEqual(json.loads(unseal(out[0]['sealed_pair'])), {'client_id': 'cid', 'client_secret': 'SECRET-VALUE'})
        self.assertNotIn('SECRET-VALUE', json.dumps(out[1]))
        self.assertEqual(sorted({m for m, _ in cf.calls}), ['GET', 'POST'])
        self.assertEqual(len(cf.policies), 4)

    def test_duplicate_name_on_the_second_token_page_refuses_before_any_issue(self):
        cf = Fake(tokens=['t%d' % i for i in range(50)] + [w.NAME])
        code, out, g = drive(cf, [REQ])
        self.assertEqual((code, out), (1, [{'status': 'duplicate_token'}]))
        self.assertFalse([c for c in cf.calls if c[0] != 'GET'])

    def test_baseline_differences_refuse_before_any_issue(self):
        extra = {'name': 'Kitepon Books extra', 'decision': 'allow', 'precedence': 9, 'include': [{'everyone': {}}], 'exclude': [], 'require': []}
        wrong_token = [dict(p) for p in BASELINE]
        wrong_token[0] = {**wrong_token[0], 'include': [{'service_token': {'token_id': 'other'}}]}
        for policies in [BASELINE[:2], BASELINE + [extra], wrong_token, [{**BASELINE[0], 'require': [{'x': 1}]}] + BASELINE[1:]]:
            cf = Fake(policies=policies)
            code, out, g = drive(cf, [REQ])
            self.assertEqual((code, out), (1, [{'status': 'baseline_mismatch'}]))
            self.assertFalse([c for c in cf.calls if c[0] != 'GET'])

    def test_another_app_id_for_the_hostname_is_refused_by_the_guard(self):
        cf = Fake(apps=[{'id': 'ffffffff-0000-0000-0000-000000000000', 'name': 'Kitepon Books', 'domain': w.HOSTNAME}])
        code, out, g = drive(cf, [REQ])
        self.assertEqual((code, out), (1, [{'status': 'check_failed'}]))
        self.assertFalse([c for c in cf.calls if c[0] != 'GET'])

    def test_writer_refusal_deletes_only_the_new_token(self):
        cf = Fake()
        code, out, g = drive(cf, [REQ, json.dumps({'stored': False})])
        self.assertEqual((code, out[-1]), (1, {'status': 'not_stored'}))
        self.assertEqual([c for c in cf.calls if c[0] == 'DELETE'], [('DELETE', '/accounts/%s/access/service_tokens/%s' % (w.ACCOUNT, NEW))])


if __name__ == '__main__':
    unittest.main()
