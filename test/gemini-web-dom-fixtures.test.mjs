import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { ALWAYS_BTN, BUSY_OF, CONSENT_OF, FINISHED_OF, SEL } from '../src/gemini-web/gemini-page.mjs'

// Replays the production page expressions against captured structural DOM (test/fixtures/gemini-web/*.json), not hand-made fakes.
// shortcut: the selector matcher knows compound selectors only (tag, .class, [attr], [attr=v], [attr*=v], [attr^=v], :not([attr])); a selector with a descendant part matches nothing. Upgrade when an expression needs more.
const load = async name => JSON.parse(await readFile(new URL(`./fixtures/gemini-web/${name}.json`, import.meta.url), 'utf8'))
const attrTest = src => { const m = /^\[([\w-]+)(?:([*^]?=)"?([^"\]]*)"?)?\]$/u.exec(src); return el => { const v = el.getAttribute(m[1]); return m[2] === undefined ? v !== null : v !== null && (m[2] === '=' ? v === m[3] : m[2] === '*=' ? v.includes(m[3]) : v.startsWith(m[3])) } }
const compound = sel => { const m = /^([a-z][\w-]*)?((?:\.[\w-]+)*)((?:\[[^\]]+\])*)((?::not\(\[[^\]]+\]\))*)$/u.exec(sel.trim()); if (!m) return () => false
  const classes = m[2].split('.').filter(Boolean), attrs = (m[3].match(/\[[^\]]+\]/gu) ?? []).map(attrTest), nots = (m[4].match(/:not\((\[[^\]]+\])\)/gu) ?? []).map(s => attrTest(s.slice(5, -1)))
  return el => (!m[1] || el.tagName === m[1]) && classes.every(c => el.className.split(/\s+/u).includes(c)) && attrs.every(f => f(el)) && !nots.some(f => f(el)) }
const matcher = sel => { const list = sel.split(',').map(s => s.trim()).filter(s => !/\s/u.test(s)).map(compound); return el => list.some(f => f(el)) }
const build = (spec, parentElement = null) => {
  const attrs = spec.a ?? {}, [left, top, width, height] = spec.r ?? [0, 0, 10, 10]
  const el = { tagName: spec.t, parentElement, className: attrs.class ?? '', getAttribute: n => attrs[n] ?? null, setAttribute() {}, scrollIntoView() {}, getBoundingClientRect: () => ({ left, top, width, height }), offsetParent: {} }
  el.disabled = attrs.disabled !== undefined
  el.children = (spec.c ?? []).map(c => build(c, el))
  const own = spec.x ?? ''
  Object.defineProperty(el, 'innerText', { get: () => [own, ...el.children.map(c => c.innerText)].filter(Boolean).join('\n') })
  el.textContent = [own, ...el.children.map(c => c.textContent)].join('')
  el.all = () => el.children.flatMap(c => [c, ...c.all()])
  el.querySelectorAll = sel => el.all().filter(matcher(sel))
  el.querySelector = sel => el.querySelectorAll(sel)[0] ?? null
  el.closest = sel => { const f = matcher(sel); for (let e = el; e; e = e.parentElement) if (f(e)) return e; return null }
  return el
}
const page = async (name, edit = () => {}) => {
  const spec = await load(name); edit(spec)
  const root = build(spec)
  return { root, sandbox: { reply: root.querySelector('section[data-test-id="model-response"]'), getComputedStyle: () => ({ visibility: 'visible' }), document: { querySelectorAll: s => root.querySelectorAll(s), querySelector: s => root.querySelector(s) } } }
}
const findSpec = (spec, f) => (f(spec) ? spec : (spec.c ?? []).map(c => findSpec(c, f)).find(Boolean))

const consentReplay = async ([name, tool, always, once]) => {
  const { sandbox } = await page(name)
  assert.match(runInNewContext(CONSENT_OF, sandbox), new RegExp(tool, 'u'))
  assert.equal(runInNewContext(ALWAYS_BTN, sandbox).innerText, always)
  // a disabled always-allow leaves the card actionable (allow once) but nothing to press automatically
  const off = await page(name, s => { findSpec(s, e => e.x === always).a.disabled = '' })
  assert.match(runInNewContext(CONSENT_OF, off.sandbox), new RegExp(tool, 'u')); assert.equal(runInNewContext(ALWAYS_BTN, off.sandbox), null)
  // the allow buttons hidden (only deny left): no card
  const hidden = await page(name, s => { for (const x of [always, once]) findSpec(s, e => e.x === x).r = [0, 0, 0, 0] })
  assert.equal(runInNewContext(CONSENT_OF, hidden.sandbox), ''); assert.equal(runInNewContext(ALWAYS_BTN, hidden.sandbox), null)
}
test('consent-card-jp: the real CONSENT_OF and ALWAYS_BTN find the card and only its always-allow button (fixture-jp-consent)', () => consentReplay(['consent-card-jp', 'sendmessage', '常に許可', '今回のみ許可']))
test('consent-card-en: the real CONSENT_OF and ALWAYS_BTN find the card and only its always-allow button (fixture-en-consent)', () => consentReplay(['consent-card-en', 'sendmessage', 'Always allow', 'Allow once']))
test('finished-reply-ghost-stop: a finished reply with a visible stop-button and no send-button is a ghost Stop (fixture-ghost-stop)', async () => {
  const { sandbox } = await page('finished-reply-ghost-stop')
  const stops = sandbox.document.querySelectorAll(SEL.stop)
  assert.equal(stops.length, 1); assert.equal(stops[0].getAttribute('data-test-id'), 'stop-button'); assert.deepEqual([stops[0].getBoundingClientRect().width, stops[0].getBoundingClientRect().height], [36, 36])
  assert.equal(sandbox.document.querySelectorAll(SEL.send).length, 0)
  assert.equal(runInNewContext('(' + BUSY_OF + ')(null)', sandbox), true, 'the Stop is visible')
  assert.equal(runInNewContext(FINISHED_OF + '(reply)', sandbox), true, 'the reply has thumb_up and no aria-busy')
  assert.equal(runInNewContext(CONSENT_OF, sandbox), '')
  // the same page while the reply is still generating: aria-busy, no thumb_up -> not finished, so not a ghost
  const live = await page('finished-reply-ghost-stop', s => { const r = findSpec(s, e => e.a?.['data-test-id'] === 'model-response'); r.a['aria-busy'] = 'true'; r.c.pop() })
  assert.equal(runInNewContext(FINISHED_OF + '(reply)', live.sandbox), false)
  assert.equal(runInNewContext(BUSY_OF + '(reply)', live.sandbox), true)
  // a hidden Stop is no Stop
  const gone = await page('finished-reply-ghost-stop', s => { findSpec(s, e => e.a?.['data-test-id'] === 'stop-button').r = [0, 0, 0, 0] })
  assert.equal(runInNewContext('(' + BUSY_OF + ')(null)', gone.sandbox), false)
})
