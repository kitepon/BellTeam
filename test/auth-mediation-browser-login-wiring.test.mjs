import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { createAuthMediationFacade, createAuthMediationBrowserLogin } from '../src/auth-mediation-facade.mjs'

test('browserLogin sends browserLogin.acquire with item and origin only, and returns the answer as is', async () => {
  const calls = []
  const controller = { request: async (method, params) => { calls.push([method, params]); return { status: 'logged_in' } } }
  const port = createAuthMediationBrowserLogin({ controller })
  assert.deepEqual(await port.browserLogin({ item: 'browser-login google-quolu', origin: 'https://accounts.google.com', extra: 'x' }), { status: 'logged_in' })
  assert.deepEqual(calls, [['browserLogin.acquire', { item: 'browser-login google-quolu', origin: 'https://accounts.google.com' }]])
})

test('browserLogin rejects with the child error code', async () => {
  const controller = { request: async () => { throw Object.assign(new Error('x'), { code: 'AUTH_MEDIATION_INVALID' }) } }
  const port = createAuthMediationBrowserLogin({ controller })
  const logged = []; const quiet = console.error; console.error = line => logged.push(line)
  try { await assert.rejects(port.browserLogin({ item: 'browser-login google-quolu', origin: 'o' }), { code: 'AUTH_MEDIATION_INVALID' }) } finally { console.error = quiet }
  assert.deepEqual(JSON.parse(logged[0]), { component: 'auth-mediation', method: 'browserLogin.acquire', code: 'AUTH_MEDIATION_INVALID' })
})

test('the facade that seats, sockets and the relay receive has no browserLogin', () => {
  const facade = createAuthMediationFacade({ controller: { request: async () => ({}) }, bots: { projectPath: () => '/x' } })
  assert.equal('browserLogin' in facade, false)
})

test('browserLogin is named only by the parent wiring and the auth-mediation child side, never by a seat-reachable file; the wiring passes the fixed item and origin to the browser service', () => {
  const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(dir + '/' + e.name) : [dir + '/' + e.name])
  const users = walk(new URL('../src', import.meta.url).pathname).filter(p => p.endsWith('.mjs') && /browserLogin/.test(readFileSync(p, 'utf8'))).map(p => p.split('/src/')[1]).sort()
  // Parent wiring: the facade file + application-services. Child side (protocol, core, service) legitimately names the request method. Seat paths (mcp-tools, sockets, relay, Owner API) must stay out.
  const allowed = ['application-services.mjs', 'auth-mediation-facade.mjs', 'auth-mediation-protocol.mjs', 'auth-mediation/core.mjs', 'auth-mediation/service.mjs']
  assert.deepEqual(users.filter(name => !allowed.includes(name)), [])
  assert.ok(users.includes('application-services.mjs') && users.includes('auth-mediation-facade.mjs'))
  const services = readFileSync(new URL('../src/application-services.mjs', import.meta.url), 'utf8')
  assert.match(services, /googleAutoLogin: \(\) => authMediationBrowserLogin \? authMediationBrowserLogin\.browserLogin\(\{ item: 'browser-login google-quolu', origin: 'https:\/\/accounts\.google\.com' \}\)/u)
  assert.match(services, /seatExists:\s*botId\s*=>\s*botId\s*===\s*MODELS_TAB\s*\|\|\s*bots\.has\(botId\)/u)
  assert.doesNotMatch(services, /authMediation\.browserLogin/u)
})
