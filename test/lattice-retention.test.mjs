import './helpers/no-live-root.mjs'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createLatticeCli } from '../src/lattice/cli.mjs'
import { createLatticeCore } from '../src/lattice/core.mjs'
import { createLatticeFacade } from '../src/lattice-facade.mjs'
import { validateLatticeRequest, validateLatticeResult } from '../src/lattice-protocol.mjs'

const bin = new URL('../distribution/lattice/node_modules/@quolu/lattice/bin/lattice.mjs', import.meta.url).pathname

test('real Lattice: the retention port lists, exports and removes an archived plan; history keeps its row as stored', { skip: !existsSync(bin) && 'distribution/lattice not installed' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'lattice-retention-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cli = createLatticeCli({ bin, chartsRoot: join(root, 'charts'), home: join(root, 'home'), stateDir: join(root, 'state') })
  const core = createLatticeCore({ cli, log: () => {} })
  // The facade over the child's own validators, without the process.
  const facade = createLatticeFacade({ nudgeMs: null, controller: { request: async (method, params) => {
    validateLatticeRequest(method, params, { generation: 'g' })
    const value = await core[method](params)
    validateLatticeResult(method, value)
    return value
  } } })
  const seat = async (args, input = null) => {
    const result = await cli.run({ id: 'alpha', args, input, env: { LATTICE_SEAT_ID: 'bot-a' } })
    assert.equal(result.exitCode, 0, args.join(' ') + result.stderr)
    return result
  }
  // Two finished plans: Lattice keeps the most recently finished group in the working store.
  for (const plan of ['old', 'new']) {
    await seat(['plan', 'create', '--json'], { schema: 'lattice.plan_create_input.v7', plan_key: plan, phases: [{ phase_id: 'p1', title: 'P' }],
      tasks: [{ task_id: 't1', title: 'Title ' + plan, kind: 'task', phase_id: 'p1', purpose: 'the ' + plan + ' state is reached', design_memo: 'memo' }], hard_dependencies: [] })
    await seat(['todo', 'start', '--plan', plan, '--task', 't1', '--json'])
    await seat(['todo', 'done', '--plan', plan, '--task', 't1', '--message', 'ok', '--json'])
    await seat(['todo', 'phase', 'close-unaudited', '--plan', plan, '--phase', 'p1', '--reason', 'test', '--json'])
  }
  await seat(['todo', 'archive', '--json'])
  const later = '2100-01-01T00:00:00+00:00'
  assert.deepEqual(await facade.retention.charts(), { project_ids: ['alpha'] })
  const { items } = await facade.retention.list({ project_id: 'alpha', before: later })
  assert.deepEqual(items.map(item => item.item_id), ['alpha#old'])
  const { digest } = await facade.retention.export({ item_id: 'alpha#old', to: join(root, 'out') })
  await assert.rejects(facade.retention.export({ item_id: 'alpha#old', to: join(root, 'out') }), { code: 'ARCHIVE_EXPORT_TARGET_NOT_EMPTY' })
  assert.equal((await facade.retention.remove({ item_id: 'alpha#old', digest: 'sha256:' + '0'.repeat(64), in_git: false })).outcome, 'changed')
  assert.deepEqual(await facade.retention.remove({ item_id: 'alpha#old', digest, in_git: items[0].in_git }), { outcome: 'removed', state: 'offloaded', digest })
  assert.equal((await facade.retention.remove({ item_id: 'alpha#old', digest, in_git: false })).outcome, 'gone')
  const effect = async () => ({ members: [] })
  const page = await core.history({ projectId: 'alpha', before: null, limit: 10 }, effect)
  validateLatticeResult('history', page)
  assert.equal(page.cards.find(card => card.plan === 'old').stored, 'elsewhere')
  const shown = await core.run({ from: 'bot-a', projectId: 'alpha', args: ['todo', 'show', '--plan', 'old', '--task', 't1', '--json'], input: null })
  assert.equal(shown.result.code, 'PLAN_STORED_ELSEWHERE')
  assert.match(shown.result.detail.next_action, /seat cannot restore/u)
  assert.doesNotMatch(shown.result.detail.next_action, /todo archive restore/u)
})
