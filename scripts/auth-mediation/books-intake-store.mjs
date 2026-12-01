#!/usr/bin/env node
// Fixed sink of the five `run books-intake-<seat>` items (README F22). The issuer pipes ONE JSON pair {client_id, client_secret} on stdin; the module starts this helper with the writer's
// service-account token and the fixed seat, item title and vault in the item's run_env_* fields, so the issuer never holds any write authority. It writes one new item through `op`, reads it back, and
// exits 0 only after the stored values match. An item with that title already there is never touched (exit 3). Only a status line leaves, never a value, never the seat.
// shortcut: list-then-create is not atomic; the module runs one run per item (no run_parallel), so two issuers of the same seat cannot overlap. Upgrade if parallel runs are ever allowed.
import { spawn } from 'node:child_process'

export const SEATS = Object.freeze(['blanc', 'noir', 'priv', 'ade', 'cocoa']), MAX_INPUT = 4096
export const EXIT = { stored: 0, exists: 3, 'not-stored': 2, unavailable: 2, invalid: 1, 'not-verified': 4 }
const fail = status => Object.assign(new Error(status), { status })

export function parsePair(raw) {
  let value; try { value = JSON.parse(raw) } catch { throw fail('invalid') }
  const keys = value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).sort().join() : ''
  if (keys !== 'client_id,client_secret' || ![value.client_id, value.client_secret].every(v => typeof v === 'string' && /^[\x21-\x7e]{1,512}$/u.test(v))) throw fail('invalid')
  return { client_id: value.client_id, client_secret: value.client_secret }
}

const op = (bin, args, input, env) => new Promise(resolve => {
  const child = spawn(bin, args, { env, stdio: ['pipe', 'pipe', 'ignore'] }); let out = ''
  const timer = setTimeout(() => child.kill('SIGKILL'), 20000)
  child.stdout.on('data', c => { out += c; if (out.length > 1 << 20) child.kill('SIGKILL') })
  child.on('error', () => { clearTimeout(timer); resolve({ code: -1, out: '' }) })
  child.on('close', code => { clearTimeout(timer); resolve({ code, out }) })
  child.stdin.on('error', () => {}); child.stdin.end(input ?? '')
})
const json = text => { try { return JSON.parse(text) } catch { return null } }
const valueOf = (item, label) => item?.fields?.find(f => f.label === label)?.value

// settings: {seat, item, vault, bin, env}; returns the status string on success, throws {status} otherwise.
export async function store(settings, raw) {
  const { seat, item, vault, bin, env } = settings
  if (!SEATS.includes(seat) || !/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,79}$/u.test(item ?? '') || !item.split(/[ ._-]/u).includes(seat) || !/^[A-Za-z0-9]{1,64}$/u.test(vault ?? '') || !(bin ?? '').startsWith('/')) throw fail('invalid')
  if (Buffer.byteLength(raw) > MAX_INPUT) throw fail('invalid')
  const pair = parsePair(raw)
  const list = await op(bin, ['item', 'list', '--vault', vault, '--format', 'json'], '', env), titles = json(list.out)
  if (list.code !== 0 || !Array.isArray(titles)) throw fail('unavailable')
  if (titles.some(t => t?.title === item)) throw fail('exists') // never replace what Sakura or a former run put there
  const template = { title: item, category: 'API_CREDENTIAL', fields: [{ id: 'client_id', label: 'client_id', type: 'STRING', value: pair.client_id }, { id: 'client_secret', label: 'client_secret', type: 'CONCEALED', value: pair.client_secret }] }
  const made = await op(bin, ['item', 'create', '--vault', vault, '--format', 'json', '-'], JSON.stringify(template), env), created = json(made.out)
  if (made.code !== 0 || typeof created?.id !== 'string') throw fail('not-stored')
  const back = await op(bin, ['item', 'get', created.id, '--vault', vault, '--format', 'json'], '', env), got = json(back.out)
  if (back.code === 0 && valueOf(got, 'client_id') === pair.client_id && valueOf(got, 'client_secret') === pair.client_secret) return 'stored'
  await op(bin, ['item', 'delete', created.id, '--vault', vault], '', env) // only the item this run just made
  throw fail('not-verified')
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const chunks = []; let size = 0
  for await (const chunk of process.stdin) { size += chunk.length; if (size > MAX_INPUT) break; chunks.push(chunk) }
  let status
  try {
    status = size > MAX_INPUT ? (() => { throw fail('invalid') })() : await store({ seat: process.env.BOOKS_INTAKE_SEAT, item: process.env.BOOKS_INTAKE_ITEM, vault: process.env.BOOKS_INTAKE_VAULT, bin: process.env.BOOKS_INTAKE_OP ?? '/srv/bellteam/shared/tools/onepassword/bin/op',
      env: { PATH: process.env.PATH, HOME: process.env.HOME, OP_SERVICE_ACCOUNT_TOKEN: process.env.OP_SERVICE_ACCOUNT_TOKEN } }, Buffer.concat(chunks).toString('utf8'))
  } catch (error) { status = error?.status in EXIT ? error.status : 'unavailable' }
  process.stdout.write(JSON.stringify({ status }) + '\n', () => process.exit(EXIT[status]))
}
