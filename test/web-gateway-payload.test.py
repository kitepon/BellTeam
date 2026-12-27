"""PR gate: the signed web-gateway payload holds every relative import."""
import json
from pathlib import Path
import subprocess
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
from module_artifact_package import WEB_GATEWAY_PATHS


class GatewayPayloadImportsTest(unittest.TestCase):
    def test_web_gateway_payload_holds_every_relative_import(self):
        # F24 added an import of integrations/ratchet to src/ but not to the path list: PR CI stayed green, the signed child died on import.
        files = subprocess.check_output(['git', 'ls-files', '-z', '--', *WEB_GATEWAY_PATHS], cwd=ROOT, text=True).split('\0')[:-1]
        script = """
import { SourceTextModule } from 'node:vm';
import { readFileSync } from 'node:fs';
import { dirname, posix, resolve } from 'node:path';
const files = JSON.parse(readFileSync(0, 'utf8')), selected = new Set(files), missing = [];
for (const file of files.filter(name => name.endsWith('.mjs'))) {
  // The packager overwrites this one file with the server profile.
  const source = file === 'src/distribution-profile.mjs' ? 'distribution/server/distribution-profile.mjs' : file;
  const module = new SourceTextModule(readFileSync(resolve(process.argv[1], source), 'utf8'));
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


if __name__ == '__main__':
    unittest.main()
