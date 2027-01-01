import assert from 'node:assert/strict'
import test from 'node:test'

import { createObserverDue } from '../src/observer-timer.mjs'

test('the observer check rests for 15 s only when no turn changed', () => {
  let at = 0, changed
  const due = createObserverDue({ now: () => at, transport: { watchCurrentTurn: listener => { changed = listener; return () => {} } } })
  const ticks = (from, to) => { const run = []; for (at = from; at <= to; at += 5000) if (due.due()) run.push(at / 1000); return run }
  assert.deepEqual(ticks(0, 55000), [0, 15, 30, 45])
  at = 57000
  changed()
  assert.deepEqual(ticks(60000, 95000), [60, 65, 70, 75, 90])
})
