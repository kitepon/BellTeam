import test from 'node:test'
import assert from 'node:assert/strict'
import { choose, foxJobs } from '../scripts/ci-runner-choice.mjs'

test('unit tests go to a hosted runner only when the queue for Fox is long', () => {
  const fox = ['self-hosted', 'factory', 'fox-linux']
  assert.deepEqual(choose({ queued: 0, running: 0 }), fox)
  assert.deepEqual(choose({ queued: 0, running: 1 }), fox)
  assert.deepEqual(choose({ queued: 1, running: 6 }), fox)
  assert.equal(choose({ queued: 4, running: 6 }), 'ubuntu-24.04')
  assert.equal(choose({ queued: 1, running: 1 }), 'ubuntu-24.04')
  assert.equal(choose({ queued: 1, running: 0 }), 'ubuntu-24.04')
})

test('only queued and running Fox unit-test jobs count', async () => {
  const job = (status, labels = ['self-hosted', 'fox-linux'], name = 'Unit tests and resx parity') => ({ status, labels, name })
  const answers = {
    'actions/workflows/pr-main.yml/runs?status=queued&per_page=100': { workflow_runs: [{ id: 1 }] },
    'actions/workflows/pr-main.yml/runs?status=in_progress&per_page=100': { workflow_runs: [{ id: 2 }] },
    'actions/runs/1/jobs?per_page=100': { jobs: [job('queued'), job('queued', ['ubuntu-24.04'])] },
    'actions/runs/2/jobs?per_page=100': { jobs: [job('in_progress'), job('completed'), job('queued', undefined, 'other')] },
  }
  assert.deepEqual(await foxJobs(async path => answers[path]), { queued: 1, running: 1 })
})

// h1 overflow check a: temporary, never merged
