#!/usr/bin/env python3
"""専用Accessアプリ・機械認証と、既存Tunnelへの経路追加をAPIで設定する。"""
import argparse
import json
import os
import shlex
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from deploy.credentials import reference_config, write_private


# 'file' keeps literal secrets as before; '1password' stores references (set by --secret-store).
SECRET_STORE = 'file'


def save(path, value):
    if SECRET_STORE == '1password':
        value = reference_config(value, f'Kitepon Books {path.name}')
    write_private(path, value)
    return value


def issue_token(cf, base, path, name):
    token = cf.api(base + '/service_tokens', 'POST', {'name': name, 'duration': '8760h'})
    try:
        return save(path, token)
    except Exception:
        # Only retire the identity just issued when its secret could not be retained.
        cf.api(base + '/service_tokens/' + token['id'], 'DELETE')
        raise


def collect(request, path, method, body):
    """Return result; for a GET list follow result_info.total_pages so duplicate checks see every item."""
    payload = request(path, method, body)
    result, pages = payload['result'], (payload.get('result_info') or {}).get('total_pages') or 1
    if method != 'GET' or not isinstance(result, list) or pages <= 1:
        return result
    if pages > 50:
        raise RuntimeError('Cloudflare API: too many pages to read completely; refusing')
    separator = '&' if '?' in path else '?'
    for page in range(2, pages + 1):
        result = result + request(f'{path}{separator}page={page}', 'GET', None)['result']
    return result


class Cloudflare:
    def __init__(self, token_file):
        values = {}
        for line in token_file.read_text().splitlines():
            line = line.strip().removeprefix('export ')
            if line and not line.startswith('#') and '=' in line:
                key, value = line.split('=', 1)
                parsed = shlex.split(value, comments=True)
                values[key.strip()] = parsed[0] if parsed else ''
        self.token = os.environ.get('CF_API_TOKEN', values.get('CF_API_TOKEN', ''))
        if not self.token or self.token.startswith('op://'):
            raise ValueError('CF_API_TOKEN is an unresolved reference; run under op run --env-file=<token-file> --, or use a token file with the value.')

    def api(self, path, method='GET', body=None):
        return collect(self._request, path, method, body)

    def _request(self, path, method='GET', body=None):
        request = urllib.request.Request('https://api.cloudflare.com/client/v4' + path, method=method,
            data=json.dumps(body).encode() if body is not None else None,
            headers={'Authorization': 'Bearer ' + self.token, 'Content-Type': 'application/json'})
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                result = json.load(response)
        except urllib.error.HTTPError as exc:
            payload = json.load(exc)
            raise RuntimeError(f'Cloudflare API HTTP {exc.code}: ' + str(payload.get('errors', []))) from None
        if not result.get('success'):
            raise RuntimeError('Cloudflare API: ' + str(result.get('errors', [])))
        return result


class AuthHttpCloudflare:
    """Cloudflare API through the auth-mediation HTTP route (`auth http ITEM METHOD PATH --data-file -`); no bearer is held here."""
    def __init__(self, item, runner=subprocess.run, auth=None):
        self.item, self.runner = item, runner
        shared = Path('/srv/bellteam/shared/tools/auth-mediation/bin/auth')
        self.auth = str(auth or (shared if shared.exists() else Path.home() / '.local/bin/auth'))

    def api(self, path, method='GET', body=None):
        return collect(self._request, path, method, body)

    def _request(self, path, method='GET', body=None):
        result = self.runner([self.auth, 'http', self.item, method, '/client/v4' + path,
                              '-H', 'Content-Type: application/json', '--data-file', '-'],
                             input=json.dumps(body) if body is not None else '', capture_output=True, text=True)
        try:
            payload = json.loads(result.stdout)
        except ValueError:
            raise RuntimeError('Cloudflare API: unreadable answer from the auth route (exit %s)' % result.returncode) from None
        if result.returncode or not payload.get('success'):
            raise RuntimeError('Cloudflare API: ' + str(payload.get('errors', [])))
        return payload


def saved_token(folder, filename):
    path = folder / filename
    return json.loads(path.read_text()) if path.exists() else None


SCOPED_SUFFIXES = ('blanc', 'noir', 'priv', 'ade', 'cocoa', 'desk')  # precedence 5.. in this order; soda intake keeps 4; 'desk' = the one common desk identity


def scoped_tokens(folder):
    """Nonsecret metadata only ({suffix: {id, client_id}}); the client secret lives only in the broker."""
    return saved_token(folder, 'scoped-service-tokens.json') or {}


def policies_for(settings, token, developer=None, intake=None, scoped=None):
    policies = [
        {'name': 'Kitepon Books owner', 'decision': 'allow', 'precedence': 2,
         'include': [{'email': {'email': settings['allowed_email']}}], 'exclude': [], 'require': []},
        {'name': 'Kitepon Books agent', 'decision': 'non_identity', 'precedence': 1,
         'include': [{'service_token': {'token_id': token['id']}}], 'exclude': [], 'require': []},
    ]
    if developer is not None:
        policies.append({'name': 'Kitepon Books developer', 'decision': 'non_identity',
                         'precedence': 3,
                         'include': [{'service_token': {'token_id': developer['id']}}],
                         'exclude': [], 'require': []})
    if intake is not None:
        policies.append({'name': 'Kitepon Books soda intake', 'decision': 'non_identity',
                         'precedence': 4,
                         'include': [{'service_token': {'token_id': intake['id']}}],
                         'exclude': [], 'require': []})
    for suffix in SCOPED_SUFFIXES:
        if scoped and suffix in scoped:
            policies.append({'name': 'Kitepon Books scoped ' + suffix, 'decision': 'non_identity',
                             'precedence': 5 + SCOPED_SUFFIXES.index(suffix),
                             'include': [{'service_token': {'token_id': scoped[suffix]['id']}}],
                             'exclude': [], 'require': []})
    return policies


def policy_shape(policies):
    return {(p['name'], p['decision'], p['precedence'], json.dumps(p['include'], sort_keys=True))
            for p in policies}


def policy_matches(actual, expected):
    return (len(actual) == len(expected) and policy_shape(actual) == policy_shape(expected)
            and not any(p.get('exclude') or p.get('require') for p in actual))


def prepare(cf, settings, folder):
    account, hostname = settings['account_id'], settings['hostname']
    base = f'/accounts/{account}/access'
    apps = cf.api(base + '/apps')
    matches = [app for app in apps if app.get('domain') == hostname]
    if any(app.get('name') != 'Kitepon Books' for app in matches):
        raise RuntimeError('指定したホスト名は別のAccessアプリが使用しています。')
    token_path = folder / 'service-token.json'
    if token_path.exists():
        token = json.loads(token_path.read_text())
        cf.api(base + '/service_tokens/' + token['id'])
    else:
        token = issue_token(cf, base, token_path, 'Kitepon Books agent')
    developer_path = folder / 'developer-service-token.json'
    developer = json.loads(developer_path.read_text()) if developer_path.exists() else None
    if developer is not None:
        cf.api(base + '/service_tokens/' + developer['id'])
    intake_path = folder / 'intake-service-token.json'
    intake = json.loads(intake_path.read_text()) if intake_path.exists() else None
    if intake is not None:
        cf.api(base + '/service_tokens/' + intake['id'])
    scoped = scoped_tokens(folder)
    for item in scoped.values():
        cf.api(base + '/service_tokens/' + item['id'])
    policy = policies_for(settings, token, developer, intake, scoped)
    if matches:
        app = cf.api(base + '/apps/' + matches[0]['id'])
        actual = cf.api(base + '/apps/' + app['id'] + '/policies')
        # 既存アプリを再実行する際は、未把握の許可変更を上書きしない。
        if not policy_matches(actual, policy):
            raise RuntimeError('既存のAccessポリシーが保存した構成と異なります。変更内容を確認してください。')
    else:
        app = cf.api(base + '/apps', 'POST', {'name': 'Kitepon Books', 'domain': hostname,
            'type': 'self_hosted', 'session_duration': '24h', 'http_only_cookie_attribute': True,
            'same_site_cookie_attribute': 'lax', 'app_launcher_visible': False, 'policies': policy})
    actual = cf.api(base + '/apps/' + app['id'] + '/policies')
    if not policy_matches(actual, policy):
        raise RuntimeError('Accessの本人認証とService Authを確認できません。公開しません。')
    save(folder / 'access-app.json', app)
    server_path = folder / 'server.json'
    server = json.loads(server_path.read_text()) if server_path.exists() else {}
    service_ids = server.get('service_ids', [])
    for client_id in [token['client_id']] + ([developer['client_id']] if developer else []) + ([intake['client_id']] if intake else []) + [item['client_id'] for item in scoped.values()]:
        if client_id not in service_ids:
            service_ids.append(client_id)
    server.update({'public_url': 'https://' + hostname,
        'data_dir': '/data', 'listen_host': '0.0.0.0', 'listen_port': 8767,
        'access_team_domain': 'https://' + settings['team_domain'], 'access_audience': app['aud'],
        'allowed_emails': [settings['allowed_email']], 'service_ids': service_ids})
    save(server_path, server)
    if SECRET_STORE == '1password':
        for filename in ('client.json', 'developer-client.json'):
            (folder / filename).unlink(missing_ok=True)
    else:
        save(folder / 'client.json', {'url': 'https://' + hostname,
                                    'client_id': token['client_id'], 'client_secret': token['client_secret']})
        if developer is not None:
            save(folder / 'developer-client.json', {'url': 'https://' + hostname,
                 'client_id': developer['client_id'], 'client_secret': developer['client_secret']})
    print(json.dumps({'access_ready': True, 'app_id': app['id'], 'hostname': hostname,
                      'policies': [p['decision'] for p in actual]}, ensure_ascii=False))


def prepare_developer(cf, settings, folder):
    base = f"/accounts/{settings['account_id']}/access"
    matches = [app for app in cf.api(base + '/apps') if app.get('domain') == settings['hostname']]
    if len(matches) != 1 or matches[0].get('name') != 'Kitepon Books':
        raise RuntimeError('既存のBooks Accessアプリを一意に確認できません。')
    original = json.loads((folder / 'service-token.json').read_text())
    cf.api(base + '/service_tokens/' + original['id'])
    app_id = matches[0]['id']
    actual = cf.api(base + '/apps/' + app_id + '/policies')
    intake = saved_token(folder, 'intake-service-token.json')
    scoped = scoped_tokens(folder)
    baseline = policies_for(settings, original, None, intake, scoped)
    developer_path = folder / 'developer-service-token.json'
    if developer_path.exists():
        developer = json.loads(developer_path.read_text())
        cf.api(base + '/service_tokens/' + developer['id'])
    else:
        if not policy_matches(actual, baseline):
            raise RuntimeError('既存のAccessポリシーが想定と異なります。新しい認証は作りません。')
        developer = issue_token(cf, base, developer_path, 'Kitepon Books developer')
    expected = policies_for(settings, original, developer, intake, scoped)
    if policy_matches(actual, baseline):
        cf.api(base + '/apps/' + app_id + '/policies', 'POST', next(p for p in expected if p['name'] == 'Kitepon Books developer'))
    elif not policy_matches(actual, expected):
        raise RuntimeError('既存のAccessポリシーが想定と異なります。変更内容を確認してください。')
    prepare(cf, settings, folder)


def issue_private(cf, base, path, name, sink):
    """Issue a token and hand {client_id, client_secret} only to sink; persist id metadata only; retire this token if the sink fails."""
    token = cf.api(base + '/service_tokens', 'POST', {'name': name, 'duration': '8760h'})
    try:
        sink(token['client_id'], token['client_secret'])
    except Exception:
        cf.api(base + '/service_tokens/' + token['id'], 'DELETE')
        raise
    meta = {'id': token['id'], 'client_id': token['client_id']}
    write_private(path, meta)
    return meta


def prepare_intake(cf, settings, folder, sink=None):
    """Soda取り込み専用の4つ目の機械認証を、既存の3方針を変えずに追加する。"""
    base = f"/accounts/{settings['account_id']}/access"
    matches = [app for app in cf.api(base + '/apps') if app.get('domain') == settings['hostname']]
    if len(matches) != 1 or matches[0].get('name') != 'Kitepon Books':
        raise RuntimeError('既存のBooks Accessアプリを一意に確認できません。')
    original = json.loads((folder / 'service-token.json').read_text())
    cf.api(base + '/service_tokens/' + original['id'])
    developer = saved_token(folder, 'developer-service-token.json')
    if developer is not None:
        cf.api(base + '/service_tokens/' + developer['id'])
    app_id = matches[0]['id']
    actual = cf.api(base + '/apps/' + app_id + '/policies')
    scoped = scoped_tokens(folder)
    baseline = policies_for(settings, original, developer, None, scoped)
    intake_path = folder / 'intake-service-token.json'
    if intake_path.exists():
        intake = json.loads(intake_path.read_text())
        cf.api(base + '/service_tokens/' + intake['id'])
    else:
        if not policy_matches(actual, baseline):
            raise RuntimeError('既存のAccessポリシーが想定と異なります。新しい認証は作りません。')
        intake = (issue_private(cf, base, intake_path, 'Kitepon Books soda intake', sink) if sink
                  else issue_token(cf, base, intake_path, 'Kitepon Books soda intake'))
    expected = policies_for(settings, original, developer, intake, scoped)
    if policy_matches(actual, baseline):
        cf.api(base + '/apps/' + app_id + '/policies', 'POST', next(p for p in expected if p['name'] == 'Kitepon Books soda intake'))
    elif not policy_matches(actual, expected):
        raise RuntimeError('既存のAccessポリシーが想定と異なります。変更内容を確認してください。')
    prepare(cf, settings, folder)


def prepare_scoped(cf, settings, folder, scopes, sink):
    """Issue one scoped Service Auth token per missing seat. sink(suffix, client_id, client_secret) hands the
    secret to the broker (stdin only); no secret is written to a file or printed. A sink failure retires the new token."""
    base = f"/accounts/{settings['account_id']}/access"
    if set(scopes) - set(SCOPED_SUFFIXES):
        raise RuntimeError('未知の席があります: ' + ', '.join(sorted(set(scopes) - set(SCOPED_SUFFIXES))))
    matches = [app for app in cf.api(base + '/apps') if app.get('domain') == settings['hostname']]
    if len(matches) != 1 or matches[0].get('name') != 'Kitepon Books':
        raise RuntimeError('既存のBooks Accessアプリを一意に確認できません。')
    original = json.loads((folder / 'service-token.json').read_text())
    cf.api(base + '/service_tokens/' + original['id'])
    developer = saved_token(folder, 'developer-service-token.json')
    intake = saved_token(folder, 'intake-service-token.json')
    for item in (developer, intake):
        if item is not None:
            cf.api(base + '/service_tokens/' + item['id'])
    app_id = matches[0]['id']
    actual = cf.api(base + '/apps/' + app_id + '/policies')
    have = scoped_tokens(folder)
    baseline = policies_for(settings, original, developer, intake, have)
    if not policy_matches(actual, baseline):
        raise RuntimeError('既存のAccessポリシーが想定と異なります。新しい認証は作りません。')
    for suffix in SCOPED_SUFFIXES:
        if suffix not in scopes or suffix in have:
            continue
        token = cf.api(base + '/service_tokens', 'POST', {'name': 'Kitepon Books scoped ' + suffix, 'duration': '8760h'})
        try:
            sink(suffix, token['client_id'], token['client_secret'])
        except Exception:
            cf.api(base + '/service_tokens/' + token['id'], 'DELETE')
            raise
        have[suffix] = {'id': token['id'], 'client_id': token['client_id']}
        write_private(folder / 'scoped-service-tokens.json', have)
        policy = next(p for p in policies_for(settings, original, developer, intake, have)
                      if p['name'] == 'Kitepon Books scoped ' + suffix)
        cf.api(base + '/apps/' + app_id + '/policies', 'POST', policy)
    prepare(cf, settings, folder)
    server_path = folder / 'server.json'
    server = json.loads(server_path.read_text())
    server['service_scopes'] = {**server.get('service_scopes', {}),
                                **{have[s]['client_id']: sorted(set(names)) for s, names in scopes.items() if s in have}}
    save(server_path, server)


def broker_sink(command):
    """Pipe {client_id, client_secret} as JSON on stdin to the broker command (e.g. an auth-admin store call)."""
    def sink(suffix, client_id, client_secret):
        result = subprocess.run(command + [suffix], input=json.dumps({'client_id': client_id, 'client_secret': client_secret}),
                                capture_output=True, text=True)
        if result.returncode:
            raise RuntimeError('ブローカーへの保存に失敗しました。発行した認証は取り消します。')
    return sink


def publish(cf, settings, folder):
    app = json.loads((folder / 'access-app.json').read_text())
    path = f'/accounts/{settings["account_id"]}/cfd_tunnel/{settings["tunnel_id"]}/configurations'
    before = cf.api(path)
    backup = folder / 'tunnel-before-publish.json'
    if not backup.exists():
        save(backup, before)
    config = before['config']
    ingress = config['ingress']
    desired = {'hostname': settings['hostname'], 'service': settings['origin'],
               'originRequest': {'httpHostHeader': settings['hostname'], 'access': {'required': True, 'audTag': [app['aud']],
                                            'teamName': settings['team_domain'].split('.')[0]}}}
    current = [r for r in ingress if r.get('hostname') == settings['hostname']]
    if current and current != [desired]:
        raise RuntimeError('このホスト名のTunnel経路が想定と異なります。上書きしません。')
    if not current:
        if ingress[-1].get('service') != 'http_status:404' or ingress[-1].get('hostname'):
            raise RuntimeError('Tunnelの最終ルールを確認できません。')
        config['ingress'] = ingress[:-1] + [desired, ingress[-1]]
        cf.api(path, 'PUT', {'config': config})
    after = cf.api(path)
    if after['config']['ingress'] != config['ingress']:
        raise RuntimeError('Tunnelの反映結果が一致しません。')
    dns_path = f'/zones/{settings["zone_id"]}/dns_records'
    records = cf.api(dns_path + '?name=' + settings['hostname'])
    cname = settings['tunnel_id'] + '.cfargotunnel.com'
    if records:
        if len(records) != 1 or records[0]['type'] != 'CNAME' or records[0]['content'] != cname or not records[0]['proxied']:
            raise RuntimeError('既存DNSが想定と異なります。上書きしません。')
    else:
        cf.api(dns_path, 'POST', {'type': 'CNAME', 'name': settings['hostname'],
                                'content': cname, 'proxied': True, 'ttl': 1})
    print(json.dumps({'route_ready': True, 'hostname': settings['hostname']}, ensure_ascii=False))


def main():
    parser = argparse.ArgumentParser(description='Kitepon Books専用のCloudflare設定')
    parser.add_argument('command', choices=['prepare', 'prepare-developer', 'prepare-intake', 'prepare-scoped', 'publish'])
    parser.add_argument('--settings', type=Path, required=True)
    parser.add_argument('--environment', type=Path)
    parser.add_argument('--token-file', type=Path, default=Path.home() / '.config/cloudflare-api.env')
    parser.add_argument('--scopes', type=Path, help='prepare-scoped: JSON {suffix: [operations]}')
    parser.add_argument('--broker-command', nargs='+', help='prepare-scoped: command that reads the secret JSON on stdin; the seat suffix is appended')
    parser.add_argument('--cf-auth-item', help='use the auth-mediation HTTP item for the Cloudflare API instead of a bearer token file')
    parser.add_argument('--secret-store', choices=['file', '1password'], default='file')
    args = parser.parse_args()
    global SECRET_STORE
    SECRET_STORE = args.secret_store
    os.umask(0o077)
    settings = json.loads(args.settings.read_text())
    if args.cf_auth_item:
        cf = AuthHttpCloudflare(args.cf_auth_item)
    else:
        cf = Cloudflare(args.token_file)
        if cf.api('/user/tokens/verify')['status'] != 'active':
            raise RuntimeError('管理トークンが有効ではありません。')
    if args.command == 'prepare-developer':
        if args.environment is None:
            raise RuntimeError('開発者接続の起動確認には--environmentが必要です。')
        deployment = json.loads(args.environment.read_text())
        if Path(deployment['BOOKS_CONFIG_DIR']).resolve() != args.settings.parent.resolve():
            raise RuntimeError('配置設定とAccess設定の保存先が異なります。')
        backup = args.settings.parent / 'server.json.before-developer'
        if not backup.exists():
            save(backup, json.loads((args.settings.parent / 'server.json').read_text()))
        prepare_developer(cf, settings, args.settings.parent)
        commit = subprocess.check_output(['git', 'rev-parse', 'HEAD'],
            cwd=Path(__file__).resolve().parents[3], text=True).strip()
        subprocess.run([sys.executable, str(Path(__file__).with_name('run.py')),
            '--environment', str(args.environment), '--commit', commit], check=True)
        from run import public_check
        public_check(deployment, commit, (args.settings.parent / 'developer-service-token.json').resolve(), 'books-cf-developer')
        print(json.dumps({'developer_access_ready': True, 'public_check': 'passed'}, ensure_ascii=False))
    elif args.command == 'prepare-intake':
        sink = None
        if args.broker_command:
            sink = lambda client_id, client_secret: broker_sink(args.broker_command)('soda', client_id, client_secret)
        prepare_intake(cf, settings, args.settings.parent, sink)
        print(json.dumps({'intake_access_ready': True}, ensure_ascii=False))
    elif args.command == 'prepare-scoped':
        if args.scopes is None or not args.broker_command:
            raise RuntimeError('prepare-scopedには--scopesと--broker-commandが必要です。')
        prepare_scoped(cf, settings, args.settings.parent, json.loads(args.scopes.read_text()),
                       broker_sink(args.broker_command))
        print(json.dumps({'scoped_access_ready': True}, ensure_ascii=False))
    elif args.command == 'prepare':
        prepare(cf, settings, args.settings.parent)
    else:
        publish(cf, settings, args.settings.parent)


if __name__ == '__main__':
    main()
