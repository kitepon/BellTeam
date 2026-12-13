import assert from 'node:assert/strict'
import test from 'node:test'
import { geminiWebPort } from '../src/gemini-web-mount.mjs'

const seat = () => { seat.calls++; return { ready() {}, watch() {}, run() {}, stop() {}, loginDone() {} } }
seat.calls = 0

test('geminiWebSeat is mounted only for an engine that declares it and a build that lists the gemini-web harness', () => {
  const on = ['claude', 'gemini-web'], off = ['claude']
  const mounted = geminiWebPort({ factory: { supportsGeminiWebSeat: true }, harnesses: on, seat })
  assert.deepEqual(Object.keys(mounted), ['geminiWebSeat'])
  assert.deepEqual(Object.keys(mounted.geminiWebSeat), ['ready', 'watch', 'run', 'stop'])
  assert.deepEqual(geminiWebPort({ factory: { supportsGeminiWebSeat: true }, harnesses: off, seat }), {})
  assert.deepEqual(geminiWebPort({ factory: {}, harnesses: on, seat }), {})
  assert.equal(seat.calls, 1, 'the seat is built only when it is mounted')
})
