import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import * as aitermClient from '../src/aiterm-client.mjs'
import { createControlApi } from '../src/http-application-api.mjs'
import { MEMBER_HARNESSES } from '../src/members/harnesses.mjs'
import { MembersAdmission } from '../src/members-admission.mjs'
import { createMembersAssembly } from '../src/members-assembly.mjs'

test('the bootstrap catalog shares live Usage CLI facts with HTTP and Members', async t => {
  if (!t.mock.module) { t.skip('requires --experimental-test-module-mocks'); return }
  const root = await mkdtemp(join(tmpdir(), 'bellteam-bootstrap-models-'))
  const previousRoot = process.env.BELLTEAM_ROOT
  process.env.BELLTEAM_ROOT = root
  t.after(async () => {
    if (previousRoot === undefined) delete process.env.BELLTEAM_ROOT
    else process.env.BELLTEAM_ROOT = previousRoot
    await rm(root, { recursive: true, force: true })
  })
  await mkdir(join(root, 'bots')) // the Members project port creates it in production
  const registration = { command: 'seat-aiterm', args: ['mcp'] }
  const calls = []
  const usage = { facade: { settings: { configuration() {} } }, async initializeSettings() {} }
  let state = 'not_installed'
  usage.harnessCli = { installed: () => ({ antigravity: { state } }) }
  t.mock.module(new URL('../src/seat-runtime.mjs', import.meta.url).href, { namedExports: {
    SeatRuntime: class {
      async migrateThroughlineStorage() { return [] }
      async aitermRegistration() { return registration }
      async removeClaudeCopies() {}
      async configureHarnesses() {}
      async membersProject() { return {} }
    },
  } })
  t.mock.module(new URL('../src/usage-assembly.mjs', import.meta.url).href, {
    namedExports: { createUsageAssembly: () => usage },
  })
  t.mock.module(new URL('../src/aiterm-client.mjs', import.meta.url).href, { namedExports: {
    ...aitermClient,
    AitermClient: class {
      constructor(options) { assert.deepEqual(options, { ...registration, seatProject: root }) }
      async call(tool, input) {
        calls.push([tool, input])
        if (state === 'not_installed') throw new Error('Antigravity CLI is missing')
        return { structuredContent: { schema: 'aiterm.agent-models.v1', harness: input.harness,
          models: [{ id: 'fixture-model', efforts: [] }], efforts: [], default_model: 'fixture-model' } }
      }
      async close() {}
    },
  } })
  const { models, bots } = await import('../src/bootstrap.mjs')
  assert.equal(bots.models, models)
  assert.equal(models.servesGeminiWeb(), MEMBER_HARNESSES.includes('gemini-web'), 'the catalog serves gemini-web exactly when Members lists it')
  const api = createControlApi({ models })
  async function readHttp() {
    let payload
    const response = { writeHead(status) { assert.equal(status, 200) }, end(body) { payload = JSON.parse(body) } }
    await api({ method: 'GET' }, response, new URL('http://fixture/api/models?harness=antigravity'))
    return payload.models.antigravity
  }
  const admission = new MembersAdmission()
  const ticket = admission.close()
  admission.adopt(ticket, 'fixture')
  admission.resume(ticket)
  const lease = admission.enter()
  t.after(() => admission.finish(lease))
  let effect
  createMembersAssembly({ root, models, membersAdmission: admission, dependencies: () => ({}),
    createProcess(options) { effect = options.onEffect; return {} } })
  const readMember = () => effect('models.read', { harness: 'antigravity' }, {
    generation: 'fixture', leaseId: lease.leaseId, rootId: 'catalog-test', ownerWrite: false,
    continuation: false, membersLease: lease,
  })
  assert.equal((await readHttp()).error.code, 'HARNESS_NOT_INSTALLED')
  await assert.rejects(readMember(), { code: 'HARNESS_NOT_INSTALLED', status: 409 })
  assert.deepEqual(calls, [])
  state = 'installed'
  assert.equal((await readHttp()).models[0].id, 'fixture-model')
  assert.equal((await readMember()).models[0].id, 'fixture-model')
  usage.harnessCli = { installed: () => ({}) }
  assert.equal((await readHttp()).models[0].id, 'fixture-model')
  assert.equal((await readMember()).models[0].id, 'fixture-model')
  assert.deepEqual(calls, Array(4).fill(['agent_models', { harness: 'antigravity-cli', cwd: root }]))
})
