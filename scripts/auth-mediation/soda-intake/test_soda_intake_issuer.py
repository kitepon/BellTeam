"""Fixture tests: fake Cloudflare transport behind the real allowlist guard, real pipes, real RSA envelope. No network, no real credential."""
import base64, io, json, os, subprocess, sys, tempfile, unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent))
import soda_intake_issuer as s

KD = tempfile.mkdtemp()
subprocess.run(['openssl', 'genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:3072', '-out', KD + '/priv.pem'], check=True, capture_output=True)
subprocess.run(['openssl', 'pkey', '-in', KD + '/priv.pem', '-pubout', '-out', KD + '/pub.pem'], check=True, capture_output=True)
with open(KD + '/pub.pem') as f:
    PUB = f.read()
REQ = json.dumps({'action': 'issue', 'recipient_public_key': PUB})
OWNER = 'owner@example.invalid'
NEW = '11111111-1111-1111-1111-111111111111'
OLD = '22222222-2222-2222-2222-222222222222'
A = s.A


def unseal(b64):
    return subprocess.run(['openssl', 'pkeyutl', '-decrypt', '-inkey', KD + '/priv.pem', '-pkeyopt', 'rsa_padding_mode:oaep',
                           '-pkeyopt', 'rsa_oaep_md:sha256', '-pkeyopt', 'rsa_mgf1_md:sha256'],
                          input=base64.b64decode(b64), capture_output=True, check=True).stdout.decode()


class Fake:
    """Transport with Cloudflare-like state; paged lists."""
    def __init__(self, extra_tokens=(), extra_apps=0, policies=None, post_fails=False, delete_fails=False, endless=False, missing=()):
        self.calls, self.post_fails, self.delete_fails, self.endless, self.missing = [], post_fails, delete_fails, endless, set(missing)
        self.tokens = [{'id': s.AGENT_TOKEN_ID, 'name': 'agent'}, {'id': s.DEVELOPER_TOKEN_ID, 'name': 'dev'}] + [dict(t) for t in extra_tokens]
        self.apps = [{'id': 'x%d' % i, 'name': 'Other', 'domain': 'x%d.example' % i} for i in range(extra_apps)] + \
                    [{'id': s.APP_ID, 'name': s.APP_NAME, 'domain': s.HOSTNAME}]
        self.policies = s.policies_expected(OWNER) if policies is None else policies

    info = True
    count_off = 0
    pages_override = None

    def page(self, path, items):
        q = dict(x.split('=') for x in path.split('?')[1].split('&'))
        n, p = int(q['per_page']), int(q['page'])
        payload = {'success': True, 'result': items[(p - 1) * n:p * n]}
        if self.info:
            payload['result_info'] = {'page': p, 'per_page': n, 'total_count': len(items) + self.count_off,
                                      'total_pages': self.pages_override or max(1, -(-len(items) // n))}
        return payload

    def __call__(self, method, path, body):
        self.calls.append((method, path))
        base = path.split('?')[0]
        if method != 'GET' or '?' not in path:
            return {'success': True, 'result': self.single(method, path, base, body)}
        return self.listed(method, path, base)

    def listed(self, method, path, base):
        if self.endless:
            self.pages_override = 51
            self.info = True
        if base == A + '/apps':
            return self.page(path, self.apps)
        if base == A + '/apps/' + s.APP_ID + '/policies':
            return self.page(path, self.policies)
        if base == A + '/service_tokens':
            return self.page(path, self.tokens)
        raise AssertionError((method, path))

    def single(self, method, path, base, body):
        if method == 'GET' and base.startswith(A + '/service_tokens/'):
            tid = base.rsplit('/', 1)[1]
            if tid in self.missing:
                raise RuntimeError('404')
            return next(t for t in self.tokens if t['id'] == tid)
        if method == 'POST' and base == A + '/service_tokens':
            assert body == {'name': s.NAME, 'duration': '8760h'}
            self.tokens.append({'id': NEW, 'name': s.NAME, 'client_id': 'cid'})
            return {'id': NEW, 'client_id': 'cid', 'client_secret': 'SECRET', 'name': s.NAME}
        if method == 'POST' and base == A + '/apps/' + s.APP_ID + '/policies':
            if self.post_fails:
                raise RuntimeError('x')
            self.policies = self.policies + [body]
            return body
        if method == 'DELETE':
            if self.delete_fails:
                raise RuntimeError('x')
            self.tokens = [t for t in self.tokens if t['id'] != base.rsplit('/', 1)[1]]
            return {}
        raise AssertionError((method, path))


def soda_policy(token_id=OLD):
    return s.policies_expected(OWNER, token_id)


def drive(fake, lines, wait=0.3, owner=OWNER):
    cf = s.Cloudflare(fake)
    r, w = os.pipe()
    os.write(w, ''.join(l + '\n' for l in lines).encode())
    out = io.StringIO()
    code = s.run(cf, owner, s.Lines(r), out, stored_wait=wait, first_wait=wait)
    return code, [json.loads(x) for x in out.getvalue().splitlines()], out.getvalue()


def posts(fake):
    return [c for c in fake.calls if c[0] == 'POST']


class T(unittest.TestCase):
    def test_success_with_evidence_and_sealed_pair(self):
        f = Fake()
        code, out, raw = drive(f, [REQ, '{"stored":true}'])
        self.assertEqual(code, 0)
        self.assertEqual(list(out[0]), ['sealed_pair'])
        self.assertEqual(unseal(out[0]['sealed_pair']), '{"client_id":"cid","client_secret":"SECRET"}')
        self.assertEqual({k: out[1][k] for k in ('status', 'token_id', 'client_id')}, {'status': 'activated', 'token_id': NEW, 'client_id': 'cid'})
        self.assertEqual(out[1]['evidence']['readback'], {'policies': 4, 'token': True})
        self.assertEqual(out[1]['evidence']['lists']['policies'], 4)
        self.assertEqual(f.policies[-1], soda_policy(NEW)[-1])
        self.assertNotIn('SECRET', raw)
        self.assertNotIn('client_secret', raw)
        self.assertNotIn(OWNER, raw)

    def test_writer_refuses_retires_only_new(self):
        f = Fake()
        code, out, _ = drive(f, [REQ, '{"stored":false}'])
        self.assertEqual((code, out[1]['status']), (1, 'not_stored'))
        self.assertEqual([c for c in f.calls if c[0] == 'DELETE'], [('DELETE', A + '/service_tokens/' + NEW)])
        self.assertEqual([t['id'] for t in f.tokens], [s.AGENT_TOKEN_ID, s.DEVELOPER_TOKEN_ID])

    def test_writer_timeout_retires(self):
        f = Fake()
        code, out, _ = drive(f, [REQ])
        self.assertEqual((code, out[1]['status']), (1, 'writer_timeout'))
        self.assertIn(('DELETE', A + '/service_tokens/' + NEW), f.calls)

    def test_retire_failure_reports_id(self):
        _, out, _ = drive(Fake(delete_fails=True), [REQ, '{"stored":false}'])
        self.assertEqual((out[1]['status'], out[1]['token_id']), ('retire_failed', NEW))

    def test_policy_failure_keeps_token(self):
        f = Fake(post_fails=True)
        code, out, _ = drive(f, [REQ, '{"stored":true}'])
        self.assertEqual((code, out[1]['status'], out[1]['token_id']), (1, 'policy_failed', NEW))
        self.assertFalse([c for c in f.calls if c[0] == 'DELETE'])

    def test_seal_failure_retires_new_token(self):
        f = Fake()
        orig, s.seal = s.seal, (lambda pem, data: (_ for _ in ()).throw(RuntimeError('x')))
        try:
            code, out, _ = drive(f, [REQ])
        finally:
            s.seal = orig
        self.assertEqual((code, out[0]['status']), (1, 'seal_failed'))
        self.assertIn(('DELETE', A + '/service_tokens/' + NEW), f.calls)

    def test_already_installed_creates_nothing(self):
        f = Fake(extra_tokens=[{'id': OLD, 'name': s.NAME, 'client_id': 'oldcid'}], policies=soda_policy())
        code, out, _ = drive(f, [REQ])
        self.assertEqual(code, 0)
        self.assertEqual({k: out[0][k] for k in ('status', 'token_id', 'client_id')}, {'status': 'already_installed', 'token_id': OLD, 'client_id': 'oldcid'})
        self.assertFalse(posts(f))
        self.assertEqual(len(out), 1)

    def test_installed_policy_with_other_shape_goes_to_reconcile(self):
        pol = soda_policy()
        pol[-1]['include'] = [{'service_token': {'token_id': OLD}}, {'email': {'email': 'x@example.invalid'}}]
        f = Fake(extra_tokens=[{'id': OLD, 'name': s.NAME}], policies=pol)
        code, out, _ = drive(f, [REQ])
        self.assertEqual((code, out[0]['status']), (1, 'reconcile_policy_shape'))
        self.assertFalse(posts(f))

    def test_installed_policy_without_named_token_goes_to_reconcile(self):
        f = Fake(policies=soda_policy())
        code, out, _ = drive(f, [REQ])
        self.assertEqual((code, out[0]['status']), (1, 'reconcile_token_state'))
        self.assertFalse(posts(f))

    def test_two_named_tokens_with_policy_go_to_reconcile(self):
        f = Fake(extra_tokens=[{'id': OLD, 'name': s.NAME}, {'id': NEW, 'name': s.NAME}], policies=soda_policy())
        self.assertEqual(drive(f, [REQ])[1][0]['status'], 'reconcile_token_state')
        self.assertFalse(posts(f))

    def test_two_soda_policies_go_to_reconcile(self):
        f = Fake(policies=soda_policy() + [soda_policy(NEW)[-1]])
        self.assertEqual(drive(f, [REQ])[1][0]['status'], 'reconcile_policy_count')
        self.assertFalse(posts(f))

    def test_named_token_without_policy_never_makes_a_second(self):
        f = Fake(extra_tokens=[{'id': OLD, 'name': s.NAME}])
        code, out, _ = drive(f, [REQ])
        self.assertEqual((code, out[0]['status'], out[0]['token_ids']), (1, 'reconcile_token_without_policy', [OLD]))
        self.assertFalse(posts(f))

    def test_duplicate_name_on_second_page_is_found(self):
        f = Fake(extra_tokens=[{'id': '%08d-0000-0000-0000-000000000000' % i, 'name': 't%d' % i} for i in range(60)] + [{'id': OLD, 'name': s.NAME}])
        self.assertEqual(drive(f, [REQ])[1][0]['status'], 'reconcile_token_without_policy')
        self.assertFalse(posts(f))

    def test_app_on_second_page_is_found(self):
        f = Fake(extra_apps=60)
        code, out, _ = drive(f, [REQ, '{"stored":true}'])
        self.assertEqual(out[-1]['status'], 'activated')
        self.assertEqual(out[-1]['evidence']['lists']['apps'], 61)

    def test_more_than_50_pages_is_refused(self):
        f = Fake(endless=True)
        code, out, _ = drive(f, [REQ])
        self.assertEqual(out[0]['status'], 'check_failed')
        self.assertFalse(posts(f))

    def test_total_pages_is_the_authority_not_a_short_page(self):
        f = Fake(extra_tokens=[{'id': '%08d-0000-0000-0000-000000000000' % i, 'name': 't%d' % i} for i in range(10)] + [{'id': OLD, 'name': s.NAME}])
        f.pages_override = 3  # page 1 holds 13 items (short), the API still says 3 pages: pages 2 and 3 are read (empty here), nothing breaks
        code, out, _ = drive(f, [REQ])
        self.assertEqual(out[0]['status'], 'reconcile_token_without_policy')
        self.assertIn(('GET', A + '/service_tokens?per_page=50&page=3'), f.calls)

    def test_exactly_50_pages_allowed_and_total_count_must_match(self):
        f = Fake(extra_tokens=[{'id': '%08d-0000-0000-0000-000000000000' % i, 'name': 't%d' % i} for i in range(2400)])
        self.assertEqual(drive(f, [REQ, '{"stored":true}'], wait=0.5)[1][-1]['status'], 'activated')
        f = Fake()
        f.count_off = 1
        self.assertEqual(drive(f, [REQ])[1][0]['status'], 'check_failed')
        self.assertFalse(posts(f))

    def test_full_page_without_result_info_is_refused(self):
        f = Fake(extra_apps=60)
        f.info = False
        self.assertEqual(drive(f, [REQ])[1][0]['status'], 'check_failed')
        self.assertFalse(posts(f))

    def test_short_page_without_result_info_is_one_page(self):
        f = Fake()
        f.info = False
        self.assertEqual(drive(f, [REQ, '{"stored":true}'])[1][-1]['status'], 'activated')

    def test_baseline_mismatches_refused_before_issue(self):
        extra = s.policies_expected(OWNER) + [{'name': 'Other', 'decision': 'allow', 'precedence': 9, 'include': [], 'exclude': [], 'require': []}]
        excl = s.policies_expected(OWNER)
        excl[0]['exclude'] = [{'email': {'email': 'y@example.invalid'}}]
        for pol, owner in [(extra, OWNER), (excl, OWNER), (s.policies_expected(OWNER), 'other@example.invalid'), (s.policies_expected(OWNER)[:2], OWNER)]:
            f = Fake(policies=pol)
            self.assertEqual(drive(f, [REQ], owner=owner)[1][0]['status'], 'baseline_mismatch')
            self.assertFalse(posts(f))

    def test_app_mismatch_refused(self):
        f = Fake()
        f.apps.append({'id': 'other-id', 'name': s.APP_NAME, 'domain': s.HOSTNAME})
        self.assertEqual(drive(f, [REQ])[1][0]['status'], 'app_mismatch')
        f = Fake()
        f.apps[-1]['id'] = 'another-app-id'
        self.assertEqual(drive(f, [REQ])[1][0]['status'], 'app_mismatch')
        self.assertFalse(posts(f))

    def test_missing_baseline_token_refused(self):
        f = Fake(missing=[s.AGENT_TOKEN_ID])
        self.assertEqual(drive(f, [REQ])[1][0]['status'], 'check_failed')
        self.assertFalse(posts(f))

    def test_bad_request_and_keys_refused_before_cloudflare(self):
        priv = Path(KD, 'priv.pem').read_text()
        subprocess.run(['openssl', 'genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:2048', '-out', KD + '/p2.pem'], check=True, capture_output=True)
        pub2 = subprocess.run(['openssl', 'pkey', '-in', KD + '/p2.pem', '-pubout'], check=True, capture_output=True, text=True).stdout
        for line, status in [('{"action":"issue"}', 'bad_request'), ('{"action":"other"}', 'bad_request'), ('nope', 'bad_request'),
                             (json.dumps({'action': 'issue', 'recipient_public_key': 'not a key'}), 'bad_public_key'),
                             (json.dumps({'action': 'issue', 'recipient_public_key': priv}), 'bad_public_key'),
                             (json.dumps({'action': 'issue', 'recipient_public_key': pub2}), 'bad_public_key')]:
            f = Fake()
            code, out, _ = drive(f, [line])
            self.assertEqual((code, out[0]['status'], f.calls), (1, status, []))

    def test_guard_refuses_unapproved_requests(self):
        f = Fake()
        cf = s.Cloudflare(f)
        for method, path in [('GET', '/user'), ('GET', A + '/service_tokens'), ('DELETE', A + '/service_tokens/' + OLD),
                             ('POST', A + '/apps'), ('PUT', A + '/apps/' + s.APP_ID + '/policies'),
                             ('GET', '/accounts/other/access/apps?per_page=50&page=1'),
                             ('GET', A + '/apps/other-app/policies?per_page=50&page=1'),
                             ('DELETE', A + '/service_tokens/' + s.AGENT_TOKEN_ID)]:
            with self.assertRaises(RuntimeError):
                cf.api(path, method)
        self.assertEqual(f.calls, [])
        cf.api(A + '/service_tokens', 'POST', {'name': s.NAME, 'duration': '8760h'})
        with self.assertRaises(RuntimeError):
            cf.api(A + '/service_tokens/' + OLD, 'DELETE')
        cf.api(A + '/service_tokens/' + NEW, 'DELETE')

    def test_origin_is_pinned_and_redirects_refused(self):
        self.assertEqual(s.ORIGIN, 'https://api.cloudflare.com/client/v4')
        self.assertIsNone(s.NoRedirect().redirect_request(None, None, 302, 'x', {}, 'https://evil.example/'))

    def test_owner_email_comes_from_the_env_file(self):
        p = Path(KD, 'owner-email')
        p.write_text(OWNER + '\n')
        self.assertEqual(s.owner_email({'OWNER_EMAIL_FILE': str(p)}), OWNER)
        p.write_text('\n')
        for env in [{}, {'OWNER_EMAIL_FILE': str(p)}, {'OWNER_EMAIL_FILE': KD + '/absent'}]:
            self.assertIsNone(s.owner_email(env))

    def test_main_stops_on_owner_email_hash_mismatch_before_any_request(self):
        p = Path(KD, 'wrong-owner')
        p.write_text('someone.else@example.invalid\n')
        env = {k: v for k, v in os.environ.items()}
        env.update({'CF_AUTH_KEY': 'k', 'CF_AUTH_EMAIL': 'e@example.invalid', 'OWNER_EMAIL_FILE': str(p)})
        r = subprocess.run([sys.executable, '-s', s.__file__], env=env, input='', capture_output=True, text=True, timeout=20)
        self.assertEqual((r.returncode, json.loads(r.stdout)), (1, {'status': 'owner_email_mismatch'}))

    def test_owner_hash_is_cocoas_constant_and_the_source_has_no_address(self):
        self.assertEqual(s.OWNER_EMAIL_SHA256, 'd02ba3a7b99b3e6d81baf5bcda408b1ac69856b2861ed3979514ed19904b4769')
        self.assertNotIn('@', Path(s.__file__).read_text().replace('@example', ''))

    def test_main_stops_without_owner_email_before_any_request(self):
        env = {k: v for k, v in os.environ.items() if k != 'OWNER_EMAIL_FILE'}
        env.update({'CF_AUTH_KEY': 'k', 'CF_AUTH_EMAIL': 'e@example.invalid'})
        r = subprocess.run([sys.executable, '-s', s.__file__], env=env, input='', capture_output=True, text=True, timeout=20)
        self.assertEqual((r.returncode, json.loads(r.stdout)), (1, {'status': 'owner_email_missing'}))

    def test_closure_imports_nothing_from_books(self):
        src = Path(s.__file__).read_text()
        self.assertNotIn('deploy', src.split('"""', 2)[2].replace('deploy/cloudflare.py', ''))
        self.assertNotIn('sandbox', src.split('"""', 2)[2])
        self.assertFalse(any(l.startswith(('import deploy', 'from deploy')) for l in src.splitlines()))


if __name__ == '__main__':
    unittest.main()
