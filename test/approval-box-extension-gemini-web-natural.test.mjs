import test from 'node:test'
import assert from 'node:assert/strict'
import { tellMessage, withdrawMessage } from '../src/approval-box-extension/owner-lane.mjs'
import { validateApprovalsEffectResult } from '../src/approval-box-extension-protocol.mjs'

const base = { projectId: 'p1', chartName: 'Chart', card: { plan: 'pl', taskId: 't1', title: 'Pick one' }, count: 1 }
const SYNTAX = /request_decision|cancel_decision|list_my_decisions|session_label|lattice tool|`/

test('gemini-web: tell and withdraw carry no tool or command syntax but keep the label and ids', () => {
  const tell = tellMessage({ ...base, harness: 'gemini-web' }), withdraw = withdrawMessage({ ...base, decisionId: 'K-1', harness: 'gemini-web' })
  for (const text of [tell, withdraw]) { assert.doesNotMatch(text, SYNTAX); assert.match(text, /"Lattice p1 pl\/t1"/) }
  assert.match(withdraw, /K-1/)
  assert.match(tell, /reminder 2/)
})

test('other or unknown harness keeps the tool-syntax message', () => {
  for (const harness of ['claude', undefined]) {
    assert.match(tellMessage({ ...base, harness }), /request_decision/)
    assert.match(withdrawMessage({ ...base, decisionId: 'K-1', harness }), /cancel_decision K-1/)
  }
})

test('the protocol accepts members.list items with or without harness, and rejects a non-string harness', () => {
  validateApprovalsEffectResult('members.list', [{ id: 'a', name: 'A', harness: 'gemini-web' }, { id: 'b', name: 'B' }])
  assert.throws(() => validateApprovalsEffectResult('members.list', [{ id: 'a', name: 'A', harness: 3 }]))
})

test('owner-language: every telling and withdrawal points to the language line and names no language', () => {
  for (const harness of ['gemini-web', 'claude-code']) {
    for (const message of [tellMessage({ ...base, harness }), withdrawMessage({ ...base, decisionId: 'K-1', harness })]) {
      assert.match(message, /language line in the Owner information/)
      assert.doesNotMatch(message, /Japanese/)
    }
  }
})
