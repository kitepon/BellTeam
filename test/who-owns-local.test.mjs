import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

test('bundled who-owns answers from HEAD in a clone without origin', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'who-owns-'))
  await mkdir(join(repo, 'docs/architecture/modules/app'), { recursive: true })
  await writeFile(join(repo, 'docs/architecture/modules/app/module.json'), JSON.stringify({ title: 'App', owner: 'o', source: ['a.js'] }))
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'ignore' })
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'x')
  const script = fileURLToPath(new URL('../integrations/assign-owner/who-owns.mjs', import.meta.url))
  assert.match(execFileSync(process.execPath, [script, '--repo', repo, '--file', 'a.js'], { encoding: 'utf8' }), /app \| App/u)
})

test('with module.c4, connections come from diagrams model; without the command they are refused, not "none"', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'who-owns-'))
  for (const id of ['app', 'lib']) {
    await mkdir(join(repo, 'docs/architecture/modules', id), { recursive: true })
    await writeFile(join(repo, 'docs/architecture/modules', id, 'module.json'), JSON.stringify({ owner: 'o', source: [id + '.js'] }))
    await writeFile(join(repo, 'docs/architecture/modules', id, 'module.c4'), '')
  }
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'ignore' })
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'x')
  const script = fileURLToPath(new URL('../integrations/assign-owner/who-owns.mjs', import.meta.url))
  const run = (...args) => spawnSync(process.execPath, [script, '--repo', repo, ...args], { encoding: 'utf8' })

  assert.match(run('--file', 'app.js').stdout, /file app\.js: app \| owner o/u)
  for (const args of [['--port', 'p_x'], ['--uses', 'lib'], ['--check']]) {
    const refused = run(...args)
    assert.equal(refused.status, 2)
    assert.match(refused.stdout, /connections not read/u)
    assert.doesNotMatch(refused.stdout, /none|0 unmatched/u)
  }

  const model = { modules: [{ id: 'app', title: 'App', ports: [], stores: [] }, { id: 'lib', title: 'Lib', ports: [{ id: 'lib.p_x', title: 'x-dispatch' }], stores: [{ id: 'lib.s' }] }],
    connections: [{ from: 'app.part', to: 'lib.p_x' }, { from: 'app', to: 'lib.s' }] }
  await mkdir(join(repo, 'diagrams/bin'), { recursive: true })
  await writeFile(join(repo, 'diagrams/bin/diagrams.mjs'), `console.log(${JSON.stringify(JSON.stringify(model))})\n`)
  assert.match(run('--uses', 'lib').stdout, /app \(o\) :: x-dispatch/u)
  assert.match(run('--check').stdout, /0 unmatched uses/u)
  assert.match(run('--file', 'lib.js').stdout, /lib \| Lib \| owner o/u)
})

test('longest-matching entry wins; equal-length ties stay listed', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'who-owns-'))
  for (const [id, source] of [['books', ['books']], ['ledger', ['books/ledger.py']], ['tie-a', ['shared/x.js']], ['tie-b', ['shared/x.js']]]) {
    await mkdir(join(repo, 'docs/architecture/modules', id), { recursive: true })
    await writeFile(join(repo, 'docs/architecture/modules', id, 'module.json'), JSON.stringify({ owner: 'o', source }))
  }
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'ignore' })
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'x')
  const script = fileURLToPath(new URL('../integrations/assign-owner/who-owns.mjs', import.meta.url))
  const file = p => spawnSync(process.execPath, [script, '--repo', repo, '--file', p], { encoding: 'utf8' }).stdout.trim()
  assert.equal(file('books/ledger.py'), 'file books/ledger.py: ledger | owner o')
  assert.equal(file('books/other.py'), 'file books/other.py: books | owner o')
  assert.equal(file('shared/x.js'), 'file shared/x.js: tie-a | owner o / tie-b | owner o')
})
