import test from 'node:test'
import assert from 'node:assert/strict'
import { AitermTransport } from '../src/aiterm-transport.mjs'
import { ConversationLifetimes } from '../src/conversation-lifetimes.mjs'
const bot = { id: 'bot-a', session: 'bot-a', harness: 'codex', project: '/tmp/report-not-issued-bot-a' }, launch = 'a'.repeat(32)
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
const tick = () => new Promise(resolve => setImmediate(resolve))
const done = () => ({ schema: 'aiterm.agent-wait-result.v1', outcome: 'done', session_id: bot.id, launch_id: launch, turn_id: 'turn-a' })
function fixture(t, { kinds = ['delivery.status'], dispatch = async () => ({ applied: true }), interim = [], ...options } = {}) {
  const gate = new ConversationLifetimes('builtin:test'), wait = deferred(), calls = []
  let native = 0
  const transport = new AitermTransport({ conversationAdmission: gate, handoffContext: async () => '',
    client: { async call(name) {
      calls.push(name)
      if (name === 'pty_send') { native++; assert.ok(gate.snapshot().active >= 2); return { structuredContent: { mode: 'agent_dispatch', session_id: bot.id, launch_id: launch, event_cursor: 10, wait_process: { executable: 'fake', args: [] } } } }
      if (name === 'pty_observe') return { _meta: { 'aiterm/interim_words': { schema: 'aiterm.interim-words.v1', event_cursor: 10, words: interim } } }
      if (name === 'pty_read') return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', turn_id: 'turn-a', text: 'reply' } }
      if (name === 'pty_list') return { _meta: { 'aiterm/seat_turns': { schema: 'aiterm.seat-turns.v1', seats: [{ session_id: bot.id, launch_id: launch, harness: 'codex-cli', turn: { state: 'running', turn_id: 'turn-a', event_cursor: 10, wait_process: { executable: 'fake', args: [] } } }] } } }
      throw Error('unexpected ' + name)
    } }, waitProcess: () => wait.promise, ...options,
  })
  t.after(async () => { wait.resolve(done()); await transport.close() })
  const root = gate.enter(undefined, 'root-a'), delivery = gate.registerDelivery(root, { deliveryId: 'delivery-a', target: bot.id, kinds, dispatch })
  return { gate, wait, calls, transport, root, delivery, get native() { return native } }
}


const refusal = () => Object.assign(Error('local access unavailable'), {code:'HARNESS_AUTH_REQUIRED',status:403,effect:'not_started'})
test('ordinary notify keeps its original early rejection while save ACK is pending',async t=>{
 const error=refusal(),saved=deferred(),entered=deferred()
 const f=fixture(t,{requireAccess:async()=>{throw error},dispatch:async()=>{entered.resolve();return saved.promise}})
 const result=f.transport.notify(bot,'ordinary',{queue:{groupId:'delivery-a'},conversationDelivery:f.delivery})
 // the caller's rejection waits the failure save ACK, and is still the original error
 let settled=false;const rejected=assert.rejects(result,e=>e===error);result.then(()=>{settled=true},()=>{settled=true})
 await entered.promise;await tick();assert.equal(settled,false)
 saved.resolve({applied:true});await rejected;await f.transport.idle(bot.id);await tick()
 f.gate.finish(f.root);assert.equal(f.gate.inspectAdmission().failed,false)
})
