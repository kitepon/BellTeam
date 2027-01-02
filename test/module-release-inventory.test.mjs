import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { validateBusinessModuleManifest } from '../src/web-gateway-release.mjs'
import { DIAGRAM_VIEW_STATE_COMPATIBILITY } from '../src/diagram-view-protocol.mjs'
import { SEAT_CLONES_STATE_COMPATIBILITY } from '../src/seat-clones-protocol.mjs'

// The release check must accept exactly what the packager puts in the archive, not another module's files.
for (const [component, stateCompatibility] of [['diagram-view', DIAGRAM_VIEW_STATE_COMPATIBILITY], ['seat-clones', SEAT_CLONES_STATE_COMPATIBILITY]]) {
  test(`${component} release check accepts the packaged file list`, () => {
    const paths = JSON.parse(execFileSync('python3', ['-B', '-c',
      'import json, sys; sys.path.insert(0, "scripts"); from web_gateway_artifact import BUSINESS_FILES as F; print(json.dumps(sorted(F[sys.argv[1]])))', component],
    { cwd: new URL('..', import.meta.url), encoding: 'utf8' }))
    const manifest = { schema: `bellteam.${component}.artifact.v1`, component, sourceCommit: 'a'.repeat(40), entry: `payload/src/${component}-entry.mjs`,
      runtime: { os: process.platform, arch: ({ x64: 'amd64', arm64: 'arm64' })[process.arch], nodeMajor: 26, parentProtocol: 1, stateCompatibility },
      files: paths.map(path => ({ path, bytes: 1, sha256: 'b'.repeat(64) })) }
    assert.equal(validateBusinessModuleManifest(component, manifest), manifest)
  })
}
