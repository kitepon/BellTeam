import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer, connect } from 'node:net'
import { mkdtemp, readFile, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRunHost, RUN_HOST_PROTOCOL } from '../src/auth-mediation-runhost.mjs'
import { createRunHostClient } from '../src/auth-mediation/runhost-client.mjs'
import { planRun, stopRuns } from '../src/auth-mediation/run.mjs'
import { createAuthCore } from '../src/auth-mediation/core.mjs'
import { createItemCache } from '../src/auth-mediation/items.mjs'
import { emptyPolicy } from '../src/auth-mediation/policy.mjs'

// The relay's side of a stream: a socket the run host joins; frames come back as [tag, bytes].
async function relaySide(dir, name) {
  const path = join(dir, name + '.sock'), frames = []; let buffer = Buffer.alloc(0), closed
  const closedP = new Promise(resolve => { closed = resolve })
  const server = createServer({ allowHalfOpen: true }, socket => {
    socket.on('data', chunk => { buffer = Buffer.concat([buffer, chunk]); while (buffer.length >= 5 && buffer.length >= 5 + buffer.readUInt32BE(1)) { const n = buffer.readUInt32BE(1); frames.push([buffer[0], buffer.subarray(5, 5 + n)]); buffer = buffer.subarray(5 + n) } })
    socket.on('end', () => socket.end()); socket.on('close', closed); socket.on('error', () => {}); server.last = socket
  })
  await new Promise(resolve => server.listen(path, resolve))
  return { path, frames, server, closed: closedP }
}
// Waits for the asserted state itself; only the test limit ends a wait that never comes true.
const until = async done => { while (!await done()) await new Promise(resolve => setTimeout(resolve, 10)) }
const FIELDS = { run_argv: JSON.stringify(['/bin/sh', '-c', 'echo hello; sleep 30']), run_survive: '1', run_stdin: '0', run_max_seconds: '0' }

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'rh-')), socketPath = join(dir, 'host.sock'), spoolPath = join(dir, 'ended.jsonl')
  const host = createRunHost({ socketPath, spoolPath, tools: '/bin/', runOptions: { root: join(dir, 'runs') } })
  await host.start()
  return { dir, host, spoolPath, client: createRunHostClient({ path: socketPath }), socketPath }
}

test('run host: a survive run outlives its stream, a later attach takes the output, stop ends it and the end record is spooled', async () => {
  const { dir, host, client } = await setup()
  const holder = JSON.stringify({ caller: { kind: 'unit', folder: '/x' }, cwd: '/x' })
  const a = await relaySide(dir, 'a')
  assert.equal((await client.run({ item: 'run svc', fields: FIELDS, stream: a.path, holder })).outcome, 'started')
  await until(() => /hello/u.test(Buffer.concat(a.frames.filter(f => f[0] === 1).map(f => f[1])).toString()))
  a.server.last.destroy(); await a.closed // the caller's stream is gone (a Body swap): the run must live on
  assert.deepEqual((await client.list()).map(r => r.item), ['run svc'])
  const b = await relaySide(dir, 'b')
  assert.equal((await client.run({ item: 'run svc', fields: FIELDS, stream: b.path, holder })).outcome, 'attached')
  await assert.rejects(client.run({ item: 'run svc', fields: FIELDS, stream: b.path, holder: JSON.stringify({ caller: { kind: 'unit', folder: '/other' }, cwd: '/other' }) }), /already in use/u)
  assert.equal((await client.stop('run svc')).stopped, 1)
  await b.closed
  await until(async () => !(await client.list()).length)
  const ended = []; await until(async () => ended.push(...await client.drain())); assert.equal(ended.length, 1); assert.equal(ended[0].item, 'run svc'); assert.equal(ended[0].holder, holder); assert.deepEqual(await client.drain(), [])
  await host.close(); a.server.close(); b.server.close()
})

test('run host: refuses what it must not run (not survive, takes input, outside the tools folder, bad item)', async () => {
  const { host, client, dir } = await setup(); const s = await relaySide(dir, 's'), holder = '{}'
  const go = fields => client.run({ item: 'run svc', fields, stream: s.path, holder })
  await assert.rejects(go({ ...FIELDS, run_survive: '0' }), /not a survive run/u)
  await assert.rejects(go({ ...FIELDS, run_stdin: '1' }), /no input/u)
  await assert.rejects(go({ ...FIELDS, run_argv: JSON.stringify(['/usr/bin/true']) }), /shared tools folder/u)
  await assert.rejects(client.run({ item: 'run ../x', fields: FIELDS, stream: s.path, holder }), /failed/u)
  assert.deepEqual(await client.list(), []); await host.close(); s.server.close()
})

test('run host: a protocol mismatch is loud for everything except stop; no host means nothing to stop', async () => {
  const { host, socketPath } = await setup()
  const raw = lines => new Promise(resolve => { const s = connect({ path: socketPath }), out = []; let buf = ''; s.setEncoding('utf8'); s.on('connect', () => s.write(lines.map(l => JSON.stringify(l)).join('\n') + '\n')); s.on('data', d => { buf += d; const parts = buf.split('\n').filter(Boolean); if (parts.length >= lines.length) { s.end(); resolve(parts.map(p => JSON.parse(p))) } }) })
  const [h, l] = await raw([{ op: 'hello', version: RUN_HOST_PROTOCOL + 1 }, { op: 'list' }])
  assert.match(h.error, /RUN_HOST_VERSION/u); assert.match(l.error, /RUN_HOST_VERSION/u)
  const [, st] = await raw([{ op: 'hello', version: RUN_HOST_PROTOCOL + 1 }, { op: 'stop', item: 'run svc' }]); assert.equal(st.outcome, 'ok')
  const [, nohello] = await raw([{ op: 'list' }, { op: 'list' }]); assert.match(nohello.error, /HELLO_REQUIRED/u)
  await host.close()
  const none = createRunHostClient({ path: socketPath + '.none' })
  assert.deepEqual(await none.stop('run svc'), { outcome: 'ok', stopped: 0 }); assert.deepEqual(await none.list(), [])
  await assert.rejects(none.run({ item: 'run svc', fields: FIELDS, stream: '/x.sock', holder: '{}' }), /not running/u)
})

test('plan: run_survive needs no input and a clean flag', () => {
  assert.equal(planRun(FIELDS).survive, true); assert.equal(planRun({ run_argv: FIELDS.run_argv }).survive, false)
  assert.throws(() => planRun({ ...FIELDS, run_stdin: undefined }), /no input/u)
  assert.throws(() => planRun({ ...FIELDS, run_survive: 'yes' }), /survive flag/u)
  stopRuns()
})

test('core: a survive item goes to the run host (no fallback), a stop or revoke stops it there at once, reconcile stops a run whose holder lost its grant and audits the end records', async () => {
  const UNIT = '/home/kite/nero', lines = [], sent = [], stops = []
  const store = { policy: { ...emptyPolicy(), vault: 'v', units: { [UNIT]: { grants: [{ command: 'run cloudflared' }] } } }, read: async () => structuredClone(store.policy) }
  const fields = { run_argv: JSON.stringify(['/srv/bellteam/shared/tools/cloudflared/bin/cloudflared']), run_survive: '1', run_stdin: '0', run_env_TOKEN: 'tok-secret-12345', other: 'x' }
  const items = createItemCache({ runOp: async () => JSON.stringify({ fields: Object.entries(fields).map(([label, value]) => ({ label, value })) }) })
  let live = [], ended = []
  const runHost = { run: async r => { sent.push(r); live = [{ item: r.item, holder: r.holder }]; return { outcome: 'started' } }, stop: async item => { stops.push(item) }, list: async () => live, drain: async () => ended.splice(0) }
  const core = createAuthCore({ store, items, audit: l => lines.push(l), roots: () => ({}), runHost })
  const ask = () => core.run({ name: 'cloudflared', via: 'host-socket', cwd: UNIT, unit: UNIT, stream: '/s/runs/x.sock' })
  assert.deepEqual(await ask(), { outcome: 'granted' })
  assert.equal(sent[0].item, 'run cloudflared'); assert.deepEqual(Object.keys(sent[0].fields).sort(), ['run_argv', 'run_env_TOKEN', 'run_stdin', 'run_survive']) // only run_* fields leave the child
  assert.equal(sent[0].fields.other, undefined); assert.ok(!JSON.stringify(lines).includes('tok-secret'))
  // an admin flush/stop reaches the host through the same flush as the local stop (invariant 3: not "wait for restart")
  store.policy.admins = ['bot-x']
  assert.equal((await core.admin('bot-x', 'flush', { command: 'run cloudflared' })).outcome, 'ok'); await new Promise(r => setImmediate(r)); assert.deepEqual(stops, ['run cloudflared'])
  // reconcile: the holder's grant was revoked while the child was away -> the run is stopped; the host's end records are audited
  store.policy.units[UNIT].grants = []; ended.push({ item: 'run cloudflared', holder: sent[0].holder, at: '2026-12-07T00:00:00.000Z', summary: { exit: 0, reason: 'exit' } })
  stops.length = 0; await core.reconcileRuns()
  assert.deepEqual(stops, ['run cloudflared']); const endLine = lines.find(l => l.outcome === 'run-ended'); assert.equal(endLine.item, 'run cloudflared'); assert.equal(endLine.via, 'run-host'); assert.equal(endLine.exit, 0)
  // a revoke stops the host's run only when its holder lost the grant; a host that cannot be listed gets the stop anyway
  store.write = async p => { store.policy = p }
  const revoke = async unit => { stops.length = 0; await core.admin('bot-x', 'revoke', { unit, command: 'run cloudflared' }); await new Promise(r => setTimeout(r, 20)); return stops }
  store.policy.units[UNIT].grants = [{ command: 'run cloudflared' }]
  assert.deepEqual(await revoke('/home/kite/other'), [])
  assert.deepEqual(await revoke(UNIT), ['run cloudflared'])
  runHost.list = async () => { throw new Error('RUN_HOST_VERSION') }
  assert.deepEqual(await revoke('/home/kite/other'), ['run cloudflared'])
  // a flush of everything reaches the hosted runs too; an import ends the ones it stops
  runHost.list = async () => live
  const admin = async (verb, args) => { stops.length = 0; await core.admin('bot-x', verb, args); await new Promise(r => setTimeout(r, 20)); return stops }
  assert.deepEqual(await admin('flush', {}), ['run cloudflared'])
  store.policy.units[UNIT].grants = [{ command: 'run cloudflared' }]
  assert.deepEqual(await admin('import', { host: 'main-server', policy: { bots: [] } }), [])
  assert.deepEqual(await admin('import', { host: 'main-server', policy: { bots: [], stopped: ['run cloudflared'] } }), ['run cloudflared'])
  store.policy.stopped = []
  const none = createAuthCore({ store, items, audit: l => lines.push(l), roots: () => ({}) })
  store.policy.units[UNIT].grants = [{ command: 'run cloudflared' }]
  assert.equal((await none.run({ name: 'cloudflared', via: 'host-socket', cwd: UNIT, unit: UNIT, stream: '/s/runs/z.sock' })).outcome, 'error') // no run host configured: refused, never run inside the child
})
