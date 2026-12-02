"""Fixture tests: fake Cloudflare, real pipes, Cocoa's real policy code. No network, no real credential."""
import base64, io, json, os, subprocess, sys, tempfile, unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent))
import soda_intake_issuer as s
from deploy import cloudflare as books

KD = tempfile.mkdtemp()
subprocess.run(['openssl', 'genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:3072', '-out', KD + '/priv.pem'], check=True, capture_output=True)
subprocess.run(['openssl', 'pkey', '-in', KD + '/priv.pem', '-pubout', '-out', KD + '/pub.pem'], check=True, capture_output=True)
PUB = open(KD + '/pub.pem').read()
REQ = json.dumps({'action': 'issue', 'recipient_public_key': PUB})


def unseal(b64):
    return subprocess.run(['openssl', 'pkeyutl', '-decrypt', '-inkey', KD + '/priv.pem', '-pkeyopt', 'rsa_padding_mode:oaep',
                           '-pkeyopt', 'rsa_oaep_md:sha256', '-pkeyopt', 'rsa_mgf1_md:sha256'],
                          input=base64.b64decode(b64), capture_output=True, check=True).stdout.decode()


SETTINGS = {'account_id': 'acc', 'hostname': 'books.example', 'allowed_email': 'owner@example.invalid'}


class FakeCF:
    def __init__(self, tokens=(), policy_post_fails=False, delete_fails=False, baseline_ok=True):
        self.calls, self.tokens, self.fail_post, self.fail_del = [], list(tokens), policy_post_fails, delete_fails
        self.policies = books.policies_for(SETTINGS, {'id': 'orig'}) if baseline_ok else []

    extra = 0

    @staticmethod
    def page(path, items):
        q = dict(x.split('=') for x in path.split('?')[1].split('&'))
        n, p = int(q['per_page']), int(q['page'])
        return items[(p - 1) * n:p * n]

    def api(self, path, method='GET', body=None):
        self.calls.append((method, path))
        if '/access/apps?' in path:
            return self.page(path, [{'id': 'app%d' % i, 'name': 'Other', 'domain': 'x%d' % i} for i in range(self.extra)] + [{'id': 'app1', 'name': 'Kitepon Books', 'domain': 'books.example'}])
        if path.endswith('/policies') and method == 'GET':
            return self.policies
        if path.endswith('/policies') and method == 'POST':
            if self.fail_post:
                raise RuntimeError('x')
            self.policies = self.policies + [body]
            return body
        if path.endswith('/service_tokens') and method == 'POST':
            return {'id': 'new', 'client_id': 'cid', 'client_secret': 'SECRET', 'name': body['name'], 'body': body}
        if '/service_tokens?' in path:
            return self.page(path, [{'name': n} for n in self.tokens])
        if method == 'DELETE':
            if self.fail_del:
                raise RuntimeError('x')
            return {}
        return {}


def drive(cf, lines, wait=0.3):
    folder = Path(tempfile.mkdtemp())
    (folder / 'service-token.json').write_text(json.dumps({'id': 'orig', 'client_id': 'o'}))
    r, w = os.pipe()
    os.write(w, ''.join(l + '\n' for l in lines).encode())
    out = io.StringIO()
    code = s.run(books, cf, SETTINGS, folder, s.Lines(r), out, stored_wait=wait, first_wait=wait)
    return code, [json.loads(x) for x in out.getvalue().splitlines()], folder


class T(unittest.TestCase):
    def test_success(self):
        cf = FakeCF()
        code, out, folder = drive(cf, [REQ, '{"stored":true}'])
        self.assertEqual(code, 0)
        self.assertEqual(list(out[0]), ['sealed_pair'])
        self.assertEqual(unseal(out[0]['sealed_pair']), '{"client_id":"cid","client_secret":"SECRET"}')
        self.assertEqual(out[1], {'status': 'activated', 'token_id': 'new', 'client_id': 'cid'})
        self.assertNotIn('SECRET', (folder / 'intake-service-token.json').read_text())
        self.assertIn(('POST', '/accounts/acc/access/service_tokens'), cf.calls)
        self.assertEqual(cf.policies[-1]['precedence'], 4)

    def test_writer_refuses_retires_only_new(self):
        cf = FakeCF()
        code, out, _ = drive(cf, [REQ, '{"stored":false}'])
        self.assertEqual((code, out[1]), (1, {'status': 'not_stored'}))
        self.assertIn(('DELETE', '/accounts/acc/access/service_tokens/new'), cf.calls)
        self.assertEqual([c for c in cf.calls if c[0] == 'DELETE'], [('DELETE', '/accounts/acc/access/service_tokens/new')])

    def test_writer_timeout_retires(self):
        cf = FakeCF()
        code, out, _ = drive(cf, [REQ])
        self.assertEqual((code, out[1]['status']), (1, 'writer_timeout'))
        self.assertIn(('DELETE', '/accounts/acc/access/service_tokens/new'), cf.calls)

    def test_retire_failure_reports_id(self):
        code, out, _ = drive(FakeCF(delete_fails=True), [REQ, '{"stored":false}'])
        self.assertEqual(out[1], {'status': 'retire_failed', 'token_id': 'new', 'client_id': 'cid'})

    def test_policy_failure_keeps_token(self):
        cf = FakeCF(policy_post_fails=True)
        code, out, folder = drive(cf, [REQ, '{"stored":true}'])
        self.assertEqual((code, out[1]), (1, {'status': 'policy_failed', 'token_id': 'new', 'client_id': 'cid'}))
        self.assertFalse([c for c in cf.calls if c[0] == 'DELETE'])
        self.assertTrue((folder / 'intake-service-token.json').exists())

    def test_duplicate_name_refused_before_issue(self):
        cf = FakeCF(tokens=[s.NAME])
        code, out, _ = drive(cf, [REQ])
        self.assertEqual((code, out), (1, [{'status': 'duplicate_token'}]))
        self.assertNotIn(('POST', '/accounts/acc/access/service_tokens'), cf.calls)

    def test_baseline_mismatch_refused_before_issue(self):
        cf = FakeCF(baseline_ok=False)
        code, out, _ = drive(cf, [REQ])
        self.assertEqual(out, [{'status': 'baseline_mismatch'}])
        self.assertNotIn(('POST', '/accounts/acc/access/service_tokens'), cf.calls)

    def test_duplicate_name_on_second_page_is_found(self):
        cf = FakeCF(tokens=['t%d' % i for i in range(60)] + [s.NAME])
        code, out, _ = drive(cf, [REQ])
        self.assertEqual(out, [{'status': 'duplicate_token'}])
        self.assertNotIn(('POST', '/accounts/acc/access/service_tokens'), cf.calls)

    def test_app_on_second_page_is_found(self):
        cf = FakeCF()
        cf.extra = 60
        code, out, _ = drive(cf, [REQ, '{"stored":true}'])
        self.assertEqual(out[-1]['status'], 'activated')

    def test_endless_list_is_refused(self):
        cf = FakeCF()
        cf.page = lambda path, items: [{'name': 'x'}] * 50
        code, out, _ = drive(cf, [REQ])
        self.assertEqual(out, [{'status': 'check_failed'}])
        self.assertNotIn(('POST', '/accounts/acc/access/service_tokens'), cf.calls)

    def test_bad_request(self):
        code, out, _ = drive(FakeCF(), ['{"action":"other"}'])
        self.assertEqual((code, out), (1, [{'status': 'bad_request'}]))

    def test_no_plaintext_secret_on_stdout(self):
        cf = FakeCF()
        folder = Path(tempfile.mkdtemp())
        (folder / 'service-token.json').write_text(json.dumps({'id': 'orig', 'client_id': 'o'}))
        r, w = os.pipe()
        os.write(w, (REQ + '\n{"stored":true}\n').encode())
        buf = io.StringIO()
        s.run(books, cf, SETTINGS, folder, s.Lines(r), buf, stored_wait=0.3, first_wait=0.3)
        self.assertNotIn('SECRET', buf.getvalue())
        self.assertNotIn('client_secret', buf.getvalue())

    def test_bad_public_key_refused_before_cloudflare(self):
        for bad in ['not a key', open(KD + '/priv.pem').read()]:
            cf = FakeCF()
            code, out, _ = drive(cf, [json.dumps({'action': 'issue', 'recipient_public_key': bad})])
            self.assertEqual((code, out, cf.calls), (1, [{'status': 'bad_public_key'}], []))

    def test_missing_key_is_bad_request(self):
        cf = FakeCF()
        code, out, _ = drive(cf, ['{"action":"issue"}'])
        self.assertEqual((out, cf.calls), ([{'status': 'bad_request'}], []))

    def test_wrong_size_key_refused(self):
        subprocess.run(['openssl', 'genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:2048', '-out', KD + '/p2.pem'], check=True, capture_output=True)
        pub2 = subprocess.run(['openssl', 'pkey', '-in', KD + '/p2.pem', '-pubout'], check=True, capture_output=True, text=True).stdout
        cf = FakeCF()
        code, out, _ = drive(cf, [json.dumps({'action': 'issue', 'recipient_public_key': pub2})])
        self.assertEqual((out, cf.calls), ([{'status': 'bad_public_key'}], []))

    def test_seal_failure_retires_new_token(self):
        cf = FakeCF()
        orig = s.seal
        s.seal = lambda pem, data: (_ for _ in ()).throw(RuntimeError('x'))
        try:
            code, out, _ = drive(cf, [REQ])
        finally:
            s.seal = orig
        self.assertEqual((code, out), (1, [{'status': 'seal_failed'}]))
        self.assertIn(('DELETE', '/accounts/acc/access/service_tokens/new'), cf.calls)


if __name__ == '__main__':
    unittest.main()
