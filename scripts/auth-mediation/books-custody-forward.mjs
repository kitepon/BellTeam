#!/usr/bin/env node
// Fixed forwarder of the item `run books-custody-soda` (README F22). One authorized issuer call pipes ONE JSON pair {client_id, client_secret} on stdin; this helper validates it and hands it to the
// Sakura-owned protected writer over a Unix socket (item field run_env_BOOKS_CUSTODY_SOCKET, an absolute path bound into the module's container). The module holds NO 1Password write token: the
// writer owns custody and checks the peer itself (SO_PEERCRED: the module child's uid). Wire: one line {"item":"http books-cf-soda","client_id":..,"client_secret":..}, one reply line {"status":..}.
// Only a status leaves, never a value. Exit 0 only when the writer answers "stored". The item name is fixed here: no caller input and no item field can change it.
import { connect } from 'node:net'
import { EXIT, MAX_INPUT, parsePair } from './books-intake-store.mjs'

export const ITEM = 'http books-cf-soda', REPLY_MAX = 256, TIMEOUT_MS = 20000
const fail = status => Object.assign(new Error(status), { status })

export function forward(socketPath, raw, { timeoutMs = TIMEOUT_MS } = {}) {
  if (!/^\/[A-Za-z0-9._\/-]{1,200}$/u.test(socketPath ?? '') || socketPath.includes('..') || Buffer.byteLength(raw) > MAX_INPUT) return Promise.reject(fail('invalid'))
  let pair; try { pair = parsePair(raw) } catch (error) { return Promise.reject(error) }
  return new Promise((resolve, reject) => {
    const connection = connect(socketPath); let reply = ''
    const done = (error, status) => { clearTimeout(timer); connection.destroy(); error ? reject(fail(error)) : status === 'stored' ? resolve(status) : reject(fail(status in EXIT && status !== 'invalid' ? status : status === 'invalid' ? 'invalid' : 'unavailable')) }
    const timer = setTimeout(() => done('unavailable'), timeoutMs)
    connection.setEncoding('utf8'); connection.on('error', () => done('unavailable')); connection.on('close', () => done('unavailable'))
    connection.on('connect', () => connection.write(JSON.stringify({ item: ITEM, ...pair }) + '\n'))
    connection.on('data', chunk => {
      reply += chunk; if (reply.length > REPLY_MAX) return done('unavailable')
      const end = reply.indexOf('\n'); if (end < 0) return
      let answer; try { answer = JSON.parse(reply.slice(0, end)) } catch { return done('unavailable') }
      done(null, typeof answer?.status === 'string' ? answer.status : 'unavailable')
    })
  })
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const chunks = []; let size = 0
  for await (const chunk of process.stdin) { size += chunk.length; if (size > MAX_INPUT) break; chunks.push(chunk) }
  let status
  try { status = size > MAX_INPUT ? (() => { throw fail('invalid') })() : await forward(process.env.BOOKS_CUSTODY_SOCKET, Buffer.concat(chunks).toString('utf8')) }
  catch (error) { status = error?.status in EXIT ? error.status : 'unavailable' }
  process.stdout.write(JSON.stringify({ status }) + '\n', () => process.exit(EXIT[status]))
}
