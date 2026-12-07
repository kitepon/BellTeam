import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import catalog from '../src/usage/messages.ja.json' with { type: 'json' }
import { message } from '../src/usage/messages.mjs'
import { GUIDE_INSTRUCTIONS } from '../src/onboarding.mjs'

test('message returns the Japanese source text, fills named values and refuses an unknown key', () => {
  assert.equal(message('auth.harnessInvalid'), 'AIの種類を選んでください。')
  assert.equal(message('auth.loginUnsupported', { slot: message('auth.slot.2nd') }), 'このサーバーのAitermは、2つ目のアカウントのログインに対応していません。BellTeamを更新してください。')
  assert.equal(message('onboarding.guideSection', { instructions: 'X' }), '\n# 初期設定の案内\n\nX\n')
  assert.equal(GUIDE_INSTRUCTIONS, catalog['onboarding.guideInstructions'])
  assert.throws(() => message('no.such.key'), /MESSAGE_KEY_UNKNOWN/u)
})

test('every catalog key is used by the onboarding or harness-auth source, and no user text stays in code', () => {
  const code = ['onboarding', 'harness-auth'].map(name => readFileSync(new URL(`../src/${name}.mjs`, import.meta.url), 'utf8')).join('\n')
  for (const key of Object.keys(catalog))
    assert.ok(code.includes(`'${key}'`) || key.startsWith('auth.slot.') && code.includes('auth.slot.'), `unused catalog key ${key}`)
  const literals = code.split('\n').filter(line => !/^\s*\/\//u.test(line)).join('\n').match(/'[^'\n]*[\u3040-\u30ff\u4e00-\u9fff][^'\n]*'/gu)
  assert.equal(literals, null)
})
