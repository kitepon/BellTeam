import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {chmod, copyFile, mkdir, mkdtemp, rm, stat, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {promisify} from 'node:util'

test('run.sh keeps the review mark as wipe.machine.json says', {skip: process.platform === 'win32'}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'review-wipe-run-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  await mkdir(join(root, 'bin'))
  await mkdir(join(root, 'server/runtime/data/logs'), {recursive: true})
  await writeFile(join(root, 'server/runtime/data/logs/a.log'), 'VALUE')
  await writeFile(join(root, 'bin/docker'), '#!/bin/sh\ncase "$1" in inspect) echo healthy ;; esac\n')
  await chmod(join(root, 'bin/docker'), 0o755)
  for (const source of ['distribution/apple-review/wipe/run.sh', 'distribution/apple-review/wipe/wipe.machine.json', 'scripts/apple-review-wipe.mjs'])
    await copyFile(new URL('../' + source, import.meta.url), join(root, source.split('/').at(-1)))
  const env = {...process.env, PATH: join(root, 'bin') + ':' + process.env.PATH, REVIEW_SERVER_DIR: join(root, 'server')}
  const run = async code => (await promisify(execFile)('sh', [join(root, 'run.sh'), code], {env})).stdout
  const exists = path => stat(join(root, path)).then(() => true, () => false)

  assert.match(await run('0'), /no review since the last wipe/)
  await assert.rejects(run('1'))
  assert.equal(await exists('review-seen'), false)
  await run('75')
  await run('75')
  assert.equal(await exists('review-seen'), true)
  assert.match(await run('0'), /^wiped/m)
  assert.equal(await exists('review-seen'), false)
  assert.equal(await exists('server/runtime/data/logs'), false)
})
