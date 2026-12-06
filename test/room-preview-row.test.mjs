import test from 'node:test'
import assert from 'node:assert/strict'
import { roomPreviewRow, recentTimeline, TimelineIndex } from '../src/timeline-index.mjs'

test('room list preview is the newest chat row, skipping folded machine rows', () => {
  const rows = [{ id: 'a', kind: 'message', at: '2026-12-06T00:00:00Z' }, { id: 'b', kind: 'machine_event', machine_event: { display: 'fold' }, at: '2026-12-06T00:01:00Z' }]
  assert.equal(recentTimeline([new TimelineIndex(rows)], roomPreviewRow).id, 'a')
  assert.equal(roomPreviewRow({ kind: 'machine_event', machine_event: { display: 'show' } }), true)
})
