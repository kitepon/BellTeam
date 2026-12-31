import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, chmod } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { relocateServerRoots, retireModuleReleases, releaseComponents, runStateMaintenance } from '../src/server-state-transfer.mjs'

const id = letter => letter.repeat(64)
const owner = { uid: process.getuid(), gid: process.getgid() }
async function fixture(t) {
  const parent = await mkdtemp(join(tmpdir(), 'release-retire-')), privateRoot = join(parent, 'private')
  t.after(() => rm(parent, { recursive: true, force: true }))
  await mkdir(join(privateRoot, 'state'), { recursive: true }); await chmod(join(privateRoot, 'state'), 0o711)
  const put = async (path, value) => {
    await mkdir(dirname(path), { recursive: true }); await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value)); await chmod(path, 0o600)
  }
  const release = (component, name) => mkdir(join(privateRoot, component, 'releases', name), { recursive: true })
  const record = (component, current, previous, state = join(privateRoot, 'state')) => put(join(state, component + '-release.json'),
    { schema: `bellteam.${component}.adoption.v1`, currentVersionId: current, previousVersionId: previous })
  const ledger = value => put(join(privateRoot, 'state/update-ledger/ledger.json'), value)
  const left = async component => (await readdir(join(privateRoot, component, 'releases'))).sort()
  const run = () => retireModuleReleases({ privateRoot, ...owner })
  return { parent, privateRoot, release, record, ledger, left, run }
}
const operation = (planId, phase, scope = 'component') => ({ operation: { phase, plan: { planId, scope } } })
const planned = (planId, ...steps) => ({ plan: { planId }, steps })
const step = (componentId, from, target) => ({ componentId, from: { version: from, origin: 'release' }, target: { version: target, origin: 'published' } })

test('keeps selected, rollback source and unfinished targets; moves the rest and orphan memory code', async t => {
  const f = await fixture(t)
  for (const name of ['a', 'b', 'c', 'd', 'e', 'f']) await f.release('usage', id(name))
  await f.record('usage', id('a'), id('b'))
  await f.ledger({ schema: 'bellteam.module-update.ledger.v1',
    plans: [planned('old', step('usage', id('f'), id('c'))), planned('new', step('usage', id('c'), id('a'))),
      planned('all', step('usage', id('d'), id('e')), { componentId: 'container', target: { version: 'x' } },
        { componentId: 'execution', from: { version: 'a'.repeat(40), origin: 'builtin' }, target: { version: id('a'), origin: 'published' } })],
    operations: [operation('old', 'completed'), operation('new', 'completed'), operation('all', 'unknown', 'all')] })
  await f.release('memory', id('a')); await f.record('memory', id('a'), null)
  await f.release('memory', id('b'))
  for (const name of ['a', 'b', 'c']) await mkdir(join(f.privateRoot, 'memory-code', id(name)), { recursive: true })
  await f.run()
  assert.deepEqual(await f.left('usage'), ['a', 'b', 'c', 'd', 'e'].map(id))
  assert.match((await readdir(join(f.privateRoot, 'usage'))).find(name => name !== 'releases'), new RegExp(`^\\.remove-${id('f')}\\.[a-f0-9-]{36}$`))
  assert.deepEqual(await f.left('memory'), [id('a')])
  const code = await readdir(join(f.privateRoot, 'memory-code'))
  assert.ok(code.includes(id('a')) && !code.includes(id('b')) && !code.includes(id('c')))
})

test('an unreadable record keeps its component, an unreadable ledger keeps everything', async t => {
  const f = await fixture(t)
  t.mock.method(console, 'error', () => {})
  await f.release('usage', id('a')); await f.release('lattice', id('a'))
  await f.record('usage', 'broken', null)
  await f.run()
  assert.deepEqual(await f.left('usage'), [id('a')])
  assert.deepEqual(await f.left('lattice'), [])
  await f.release('lattice', id('b')); await f.ledger('{')
  await assert.rejects(f.run())
  assert.deepEqual(await f.left('lattice'), [id('b')])
})

test('a legacy layout going to-server keeps its selected releases', async t => {
  const f = await fixture(t), legacyRoot = join(f.parent, 'legacy')
  await rm(join(f.privateRoot, 'state'), { recursive: true })
  for (const name of ['a', 'b']) await f.release('usage', id(name))
  await f.record('usage', id('a'), null, join(legacyRoot, 'state'))
  await relocateServerRoots({ legacyRoot, serverRoot: f.privateRoot, direction: 'to-server', transaction: 'to-server' })
  await chmod(join(f.privateRoot, 'state'), 0o711); await chmod(join(f.privateRoot, 'state/usage-release.json'), 0o600)
  await f.run()
  assert.deepEqual(await f.left('usage'), [id('a')])
})

test('removal runs only after to-server, and its failure leaves one stdout line and no exit code', async t => {
  const out = t.mock.method(console, 'log', () => {}), err = t.mock.method(console, 'error', () => {})
  const calls = [], steps = { prepare: async () => ({}), migrate: async ({ direction }) => (calls.push(direction), {}),
    retire: async () => { calls.push('retire'); throw new Error('/secret/path') } }
  for (const command of ['prepare', 'to-legacy', 'to-server']) await runStateMaintenance(command, {}, steps)
  assert.deepEqual(calls, ['to-legacy', 'to-server', 'retire'])
  assert.equal(out.mock.callCount(), 3)
  assert.deepEqual(err.mock.calls.map(call => call.arguments), [['MODULE_RELEASE_RETIRE_FAILED']])
  assert.equal(process.exitCode, undefined)
  await assert.rejects(runStateMaintenance('to-server', {}, { migrate: async () => { throw new Error('stop') }, retire: () => assert.fail() }))
})

test('the component list is the installer allow list', async () => {
  const source = await readFile(new URL('../scripts/install-web-gateway-release.py', import.meta.url), 'utf8')
  const list = source.match(/if component_name not in \(([^)]*)\)/)[1].match(/'[^']+'/g).map(name => name.slice(1, -1))
  assert.deepEqual([...releaseComponents].sort(), list.sort())
})
