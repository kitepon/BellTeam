"""Static secrets: host op-agent -> RAM -> Docker secret mount."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

VAULT = 'ablyc4nqivsby66iw463zofefu'
RUNTIME = '/run/kitepon-books-credentials'
WRITEBACK_CRED = Path.home() / '.config/kitepon-books/oauth-writeback.cred'
WRITEBACK_NAME = 'kitepon-books-oauth-writeback'
AUTH_CLIENT = Path.home() / '.local/bin/auth'


def store_client_secret(value, title):
    if isinstance(value, str) and value.startswith('op://'):
        return value
    if not isinstance(value, str) or not value:
        raise ValueError('A client secret is missing.')
    item = {'title': title, 'category': 'API_CREDENTIAL',
            'fields': [{'id': 'credential', 'label': 'credential',
                        'type': 'CONCEALED', 'value': value}]}
    result = subprocess.run(['op', 'item', 'create', '--vault', VAULT, '--format=json', '-'],
                            input=json.dumps(item), capture_output=True, text=True)
    if result.returncode:
        raise RuntimeError('Could not save the issued credential to 1Password; use an authorized static-vault writer.')
    return f'op://{VAULT}/{json.loads(result.stdout)["id"]}/credential'


def reference_config(value, title):
    if isinstance(value, dict):
        return {key: store_client_secret(item, title) if key == 'client_secret'
                else reference_config(item, title) for key, item in value.items()}
    if isinstance(value, list):
        return [reference_config(item, title) for item in value]
    return value


def write_private(path, value):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, temporary = tempfile.mkstemp(prefix='.books-', dir=path.parent)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            json.dump(value, stream, ensure_ascii=False, indent=2)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


OPTIONAL_ENV = ('BOOKS_PUBLISH_ADDR', 'BOOKS_AUTH_CALLER_DIR', 'BOOKS_AUTH_CALLER_GID')


def optional_env(config):
    return {key: config[key] for key in OPTIONAL_ENV if config.get(key)}


def references(config):
    folder = Path(config['BOOKS_CONFIG_DIR']).resolve()
    server = json.loads((folder / 'server.json').read_text())
    values = {}
    if server.get('mf_oauth'):
        values['mf'] = server['mf_oauth']['client_secret']
    for name, filename in [('agent', 'service-token.json'), ('developer', 'developer-service-token.json')]:
        path = folder / filename
        if path.exists():
            values[name] = json.loads(path.read_text())['client_secret']
    # Literal secrets stay the default; only op:// references need the launcher.
    return {name: value for name, value in values.items()
            if isinstance(value, str) and value.startswith('op://')}, server


def launch(config, argv):
    refs, server = references(config)
    if config.get('BOOKS_AUTH_CALLER_DIR'):
        # The BellTeam auth module holds these secrets and adds them to outbound requests: nothing to resolve or mount.
        refs = {}
    writeback = bool((server.get('mf_oauth') or {}).get('token_store'))
    if not refs and not writeback:
        return dict(os.environ)
    if refs and os.environ.get('BOOKS_STATIC_SECRETS_FILE'):
        return dict(os.environ)
    if refs and os.environ.get('BOOKS_STATIC_RESOLVED') != '1':
        env = dict(os.environ, BOOKS_STATIC_RESOLVED='1')
        env.update({f'BOOKS_STATIC_{name.upper()}': value for name, value in refs.items()})
        agent = Path.home() / '.local/bin/op-agent'
        runner = str(agent) if agent.exists() else shutil.which('op') or 'op'
        result = subprocess.run([runner, 'run', '--', sys.executable, *argv], env=env)
        raise SystemExit(result.returncode)
    folder = Path(RUNTIME)
    if folder.is_symlink() or folder.stat().st_uid != os.getuid():
        raise ValueError('The runtime credential directory must belong to the Books user.')
    filesystem = subprocess.run(['stat', '-f', '-c', '%T', str(folder)],
                                capture_output=True, text=True, check=True).stdout.strip()
    if filesystem != 'ramfs':
        raise ValueError('Books runtime credentials require the host-owned ramfs mount.')
    folder.chmod(0o700)
    env = dict(os.environ)
    env.pop('OP_SERVICE_ACCOUNT_TOKEN', None)
    if writeback:
        # Optional MF OAuth 1Password store: host-encrypted SA token -> ramfs -> Compose secret.
        target = folder / 'oauth-writeback'
        subprocess.run(['systemd-creds', '--user', f'--name={WRITEBACK_NAME}', 'decrypt',
                        str(WRITEBACK_CRED), str(target)], check=True)
        target.chmod(0o600)
        env['BOOKS_OAUTH_WRITEBACK_FILE'] = str(target)
    if not refs:
        return env
    bundle = {}
    for name, ref in refs.items():
        value = env.pop(f'BOOKS_STATIC_{name.upper()}', '')
        if not value or value.startswith('op://'):
            raise ValueError('The credential launcher did not resolve all static references.')
        bundle[ref] = value
    env.pop('BOOKS_STATIC_RESOLVED', None)
    write_private(folder / 'static.json', bundle)
    # The previous image can read this RAM-only config during a rollback.
    if server.get('mf_oauth'):
        server['mf_oauth']['client_secret'] = bundle[refs['mf']]
    write_private(folder / 'legacy-server.json', server)
    env['BOOKS_STATIC_SECRETS_FILE'] = str(folder / 'static.json')
    return env


def install_boot_unit(environment):
    path = Path.home() / '.config/systemd/user/kitepon-books.service'
    path.parent.mkdir(parents=True, exist_ok=True)
    parts = [sys.executable, Path(__file__).with_name('start.py'), '--environment', environment.resolve()]
    command = ' '.join(json.dumps(str(part)) for part in parts)
    unit = ('[Unit]\nDescription=Kitepon Books runtime credentials and start\n'
            'After=network-online.target\nWants=network-online.target\nStartLimitIntervalSec=0\n\n[Service]\n'
            f'Type=oneshot\nRemainAfterExit=yes\nExecStart={command}\n'
            'Restart=on-failure\nRestartSec=30\n\n[Install]\nWantedBy=default.target\n')
    path.write_text(unit)
    subprocess.run(['systemctl', '--user', 'daemon-reload'], check=True)
    subprocess.run(['systemctl', '--user', 'enable', 'kitepon-books.service'], check=True)
