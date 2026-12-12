// Real F26 server half for scripts/apple-direct-entry-interop: speaks line-delimited base64 frames on stdio so the Swift client can be checked against src/auth-mediation/direct-entry.mjs itself.
import { generateKeyPairSync } from 'node:crypto'
import readline from 'node:readline'
import { createAuthCore } from '../../src/auth-mediation/core.mjs'
import { createItemCache } from '../../src/auth-mediation/items.mjs'
import { emptyPolicy } from '../../src/auth-mediation/policy.mjs'

const KEY = 'mac-1 qa-main password', CWD = '/srv/bellteam/bots/bot-a', SECRET = 'synthetic-pw-not-real'
const server = generateKeyPairSync('ed25519'), device = generateKeyPairSync('ed25519')
const raw = k => k.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64')
const pem = device.publicKey.export({ type: 'spki', format: 'pem' })
const store = { policy: { ...emptyPolicy(), vault: 'v', bots: { 'bot-a': { grants: [{ command: 'direct-entry ' + KEY }] } },
  direct_entries: { [KEY]: { origin: 'https://example.test', user: 'qa@example.test', label: 'QA account', device_key: pem } } }, read: async () => structuredClone(store.policy), write: async p => { store.policy = structuredClone(p) } }
const items = createItemCache({ runOp: async () => JSON.stringify({ fields: [{ label: 'entry_secret', value: SECRET }] }) })
const core = createAuthCore({ directEntry: { serverKey: server.privateKey, expirySeconds: 5 }, store, items, audit: () => {}, roots: () => ({ 'bot-a': CWD }) })
const out = (kind, value) => console.log(kind + ' ' + (Buffer.isBuffer(value) ? value.toString('base64') : JSON.stringify(value)))

out('setup', { serverPub: raw(server.publicKey), deviceSeed: device.privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32).toString('base64'), devicePem: pem, secret: SECRET })
const seat = core['direct-entry']({ device: 'mac-1', account: 'qa-main', field: 'password', botId: 'bot-a', via: 'mcp' }, {})
await new Promise(r => setTimeout(r, 20))
const session = core.openProviderSession(frame => out('frame', frame))
readline.createInterface({ input: process.stdin }).on('line', line => session.receive(Buffer.from(line.split(' ')[1], 'base64')))
const { status } = await seat
out('seat', status); process.exit(0)
