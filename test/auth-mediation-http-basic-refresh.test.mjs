import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { callHttp, createTokenState, forgetTokens } from '../src/auth-mediation/http.mjs'

// Money Forward (Books) shape, fixtures only: Basic client authentication on the token endpoint, a code exchange that returns both tokens.
const CID = 'cid-mf-1', CSECRET = 'csecret/mf+2', BASIC = Buffer.from('cid-mf-1:csecret%2Fmf%2B2').toString('base64')
const REFRESH_ITEM = { http_base: 'https://api.biz.moneyforward.example/v1', http_auth: 'oauth2-refresh', http_secret: 'placeholder-refresh-0000', http_oauth_token_url: 'https://api.biz.moneyforward.example/token',
  http_oauth_client_id: CID, http_oauth_client_secret: CSECRET, http_oauth_client_auth: 'basic', http_methods: 'GET' }
const CAPTURE_ITEM = { http_base: 'https://api.biz.moneyforward.example', http_auth: 'basic', http_secret: CID + ':' + CSECRET, http_methods: 'POST', http_capture_for: 'http mf' }
const text = r => Buffer.from(r.body, 'base64').toString()
const tokenAnswer = body => new Response(JSON.stringify(body))

test('basic client authentication: id and secret travel in the Authorization header only, the form carries just the refresh grant, and the header is scrubbed from what is shown', async () => {
  forgetTokens()
  const seen = [], file = join(await mkdtemp(join(tmpdir(), 'mf-')), 'http-tokens.json')
  const fetchImpl = async (url, o) => { seen.push({ url: String(url), headers: o.headers, body: String(o.body ?? '') }); return String(url).endsWith('/token') ? tokenAnswer({ access_token: 'access-mf-111111', expires_in: 3600 }) : new Response('echo ' + BASIC + ' ' + CSECRET + ' access-mf-111111') }
  const r = await callHttp(REFRESH_ITEM, { method: 'GET', path: '/v1/offices' }, fetchImpl, { state: createTokenState(file), item: 'http mf' })
  const token = seen.find(s => s.url.endsWith('/token'))
  assert.equal(token.headers.authorization, 'Basic ' + BASIC)
  assert.equal(token.body, 'refresh_token=placeholder-refresh-0000&grant_type=refresh_token') // no client_id, no client_secret in the form
  assert.equal(seen.find(s => !s.url.endsWith('/token')).headers.authorization, 'Bearer access-mf-111111')
  assert.equal(text(r), 'echo [redacted] [redacted] [redacted]')
  // the form style stays the default
  forgetTokens(); seen.length = 0
  await callHttp({ ...REFRESH_ITEM, http_oauth_client_auth: undefined }, { method: 'GET', path: '/v1/offices' }, fetchImpl, { state: createTokenState(file), item: 'http mf2' })
  assert.match(seen.find(s => s.url.endsWith('/token')).body, /^client_id=cid-mf-1&client_secret=/u); assert.equal(seen.find(s => s.url.endsWith('/token')).headers.authorization, undefined)
})

test('basic needs a client id; an unknown style is refused before any request', async () => {
  forgetTokens()
  let calls = 0; const fetchImpl = async () => { calls++; return tokenAnswer({ access_token: 'x'.repeat(12) }) }
  for (const bad of [{ http_oauth_client_auth: 'basic', http_oauth_client_id: undefined, http_oauth_client_secret: undefined }, { http_oauth_client_auth: 'digest' }])
    await assert.rejects(callHttp({ ...REFRESH_ITEM, ...bad }, { method: 'GET', path: '/v1/offices' }, fetchImpl, { state: null, item: 'http mf' }), /no (credential|usable client authentication)/u)
  assert.equal(calls, 0)
})

test('re-consent: a code exchange with Basic keeps BOTH tokens inside the module, the caller sees [stored] for both, the stored access token serves until it expires, then the stored refresh token renews it', async () => {
  forgetTokens()
  const file = join(await mkdtemp(join(tmpdir(), 'mf-')), 'http-tokens.json'), seen = []
  const exch = await callHttp(CAPTURE_ITEM, { method: 'POST', path: '/token', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: Buffer.from('grant_type=authorization_code&code=abc').toString('base64') },
    async (url, o) => { seen.push({ auth: o.headers.authorization }); return tokenAnswer({ access_token: 'access-NEW-222222', refresh_token: 'refresh-NEW-333333', expires_in: 3600, token_type: 'Bearer' }) }, { state: createTokenState(file), item: 'http exchange' })
  assert.equal(seen[0].auth, 'Basic ' + Buffer.from(CID + ':' + CSECRET).toString('base64'))
  assert.deepEqual(JSON.parse(text(exch)), { access_token: '[stored]', refresh_token: '[stored]', expires_in: 3600, token_type: 'Bearer' })
  const kept = JSON.parse(await readFile(file, 'utf8'))['http mf']; assert.equal(kept.token, 'refresh-NEW-333333'); assert.equal(kept.access.token, 'access-NEW-222222')
  // first API call: the stored access token, no token request
  const calls = []
  const fetchImpl = async (url, o) => { calls.push({ url: String(url), auth: o.headers.authorization, body: String(o.body ?? '') }); return String(url).endsWith('/token') ? tokenAnswer({ access_token: 'access-REFRESHED-4444', expires_in: 3600 }) : new Response('ok') }
  const state = createTokenState(file)
  await callHttp(REFRESH_ITEM, { method: 'GET', path: '/v1/offices' }, fetchImpl, { state, item: 'http mf' })
  assert.deepEqual(calls.map(c => [c.url.endsWith('/token'), c.auth]), [[false, 'Bearer access-NEW-222222']])
  // expired: the stored refresh token (Basic) renews it and the stale access token is dropped from the state
  forgetTokens(); calls.length = 0
  const all = JSON.parse(await readFile(file, 'utf8')); all['http mf'].access.until = Date.now() - 1000; await writeFile(file, JSON.stringify(all))
  await callHttp(REFRESH_ITEM, { method: 'GET', path: '/v1/offices' }, fetchImpl, { state: createTokenState(file), item: 'http mf' })
  assert.equal(calls[0].auth, 'Basic ' + BASIC); assert.equal(calls[0].body, 'refresh_token=refresh-NEW-333333&grant_type=refresh_token'); assert.equal(calls[1].auth, 'Bearer access-REFRESHED-4444')
  assert.equal(JSON.parse(await readFile(file, 'utf8'))['http mf'].access, undefined)
  // a form-encoded answer is kept and hidden the same way
  forgetTokens()
  const f2 = join(await mkdtemp(join(tmpdir(), 'mf-')), 'http-tokens.json')
  const form = await callHttp(CAPTURE_ITEM, { method: 'POST', path: '/token', body: Buffer.from('code=abc').toString('base64') }, async () => new Response('access_token=access-FORM-555555&refresh_token=refresh-FORM-666666&expires_in=3600'), { state: createTokenState(f2), item: 'http exchange' })
  assert.equal(text(form), 'access_token=[stored]&refresh_token=[stored]&expires_in=3600')
  const k2 = JSON.parse(await readFile(f2, 'utf8'))['http mf']; assert.deepEqual([k2.token, k2.access.token], ['refresh-FORM-666666', 'access-FORM-555555'])
})

test('refresh extra: a fixed resource field joins the refresh form (Basic and form style), never replaces the grant fields, and a bad option is refused before any request', async () => {
  const RES = 'https://mcp.books.example/v1', extra = 'resource=' + encodeURIComponent(RES)
  const seen = []; const fetchImpl = async (url, o) => { seen.push(String(o.body ?? '')); return tokenAnswer({ access_token: 'access-x-777777', expires_in: 3600 }) }
  const go = (fields, item) => callHttp({ ...fields, http_methods: 'GET' }, { method: 'GET', path: '/v1/offices' }, async (u, o) => String(u).endsWith('/token') ? fetchImpl(u, o) : new Response('ok'), { state: null, item })
  forgetTokens(); await go({ ...REFRESH_ITEM, http_oauth_refresh_extra: extra }, 'http mf')
  assert.equal(seen.at(-1), 'refresh_token=placeholder-refresh-0000&grant_type=refresh_token&resource=' + encodeURIComponent(RES)) // exactly one resource, after the grant fields
  forgetTokens(); await go({ ...REFRESH_ITEM, http_oauth_client_auth: undefined, http_oauth_refresh_extra: extra }, 'http mf2')
  assert.match(seen.at(-1), /^client_id=cid-mf-1&client_secret=[^&]+&refresh_token=placeholder-refresh-0000&grant_type=refresh_token&resource=/u)
  const before = seen.length
  for (const bad of ['grant_type=password', 'refresh_token=x', 'client_secret=y', 'client_id=z', 'bad key=1', 'a'.repeat(1025), 'two words=1 2']) {
    forgetTokens(); await assert.rejects(go({ ...REFRESH_ITEM, http_oauth_refresh_extra: bad }, 'http mfb'), /extra refresh field/u)
  }
  assert.equal(seen.length, before) // none of them reached the token endpoint
})
