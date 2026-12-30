import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createMembersChildChannel } from '../../src/members-ipc.mjs'
import { createMembersDispatcher } from '../../src/members/dispatcher.mjs'

let channel
const dispatcher = createMembersDispatcher({ root: process.argv[3], effect: (...args) => channel.effect(...args),
  projection: (...args) => channel.projection(...args), diagnostic: report => channel.diagnostic(report) })
channel = createMembersChildChannel({ ...dispatcher,
  // slow-owner-read: the first owner.read renders and migrates every profile (f-p12a); it is slow and must not be the ready probe.
  dispatch: async (method, params, context) => {
    if (process.argv[4] === 'slow-owner-read' && method === 'owner.read') { await new Promise(resolve => setTimeout(resolve, 3000)); await writeFile(join(process.argv[3], 'owner-read-done'), '') }
    // effect-deadline: record the timers each effect is issued with (the parent refuses docs.sync here; only the deadline matters).
    if (process.argv[4] === 'effect-deadline' && method === 'owner.read') {
      const real = globalThis.setTimeout, delays = []
      globalThis.setTimeout = (run, ms, ...rest) => { delays.push(ms); return real(run, ms, ...rest) }
      const issued = (name, value) => { delays.length = 0; channel.effect(name, value, context).catch(() => {}); return [...delays] }
      const seen = { docs: issued('terminals.docs.sync', { botId: 'bot-0123abcd', from: 'terminal-a', to: 'terminal-b' }),
        models: issued('models.read', { harness: 'claude' }) }
      globalThis.setTimeout = real
      await writeFile(join(process.argv[3], 'effect-deadlines.json'), JSON.stringify(seen))
    }
    if (process.argv[4] === 'effect-callback' && method === 'removals.read') await channel.effect('cli.configure', { botIds: [] }, context)
    return dispatcher.dispatch(method, params, context)
  }, control: (method, params, context) => {
  if (process.argv[4] === 'bad-initialize' && method === 'initialize') throw Object.assign(new Error(), { code: 'MEMBERS_FIXTURE_INITIALIZE_FAILED' })
  if (process.argv[4] === 'hang-quiesce' && method === 'quiesce') return new Promise(() => {})
  if (process.argv[4] === 'hang-initialize' && method === 'initialize') return new Promise(() => {})
  if (process.argv[4] === 'hang-exit' && method === 'exit') return new Promise(() => {})
  return dispatcher.control(method, params, context)
}, afterControl: async method => {
  if (method === 'initialize') await channel.ready()
  if (method === 'exit') await channel.close()
} })
