import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { AitermClient } from '../src/aiterm-client.mjs'

// The launcher under the fixed seat identity, with Aiterm replaced by a fixture that reports what it was given.
function launch(request) {
  const bootstrap = String.raw`
import { registerHooks } from 'node:module';
Object.assign(process,{getuid:()=>1000,geteuid:()=>1000,getgid:()=>1000,cwd:()=>'/srv/member'});
registerHooks({
 resolve(specifier,context,next){return specifier==='./aiterm-client.mjs'?{url:'fixture:aiterm-client',shortCircuit:true}:next(specifier,context)},
 load(url,context,next){return url==='fixture:aiterm-client'?{format:'module',shortCircuit:true,source:
  "export const runtimeLaunchEnv=()=>({}); export const accountLoginEnvironment=async()=>({CLAUDE_CODE_OAUTH_TOKEN:'login-value'});"+
  "export class AitermClient { async call(name,args){return {content:[{type:'text',text:JSON.stringify({cwd:args.cwd,terminal:args.terminal,remote:args.remote,env_vars:args.env_vars,set:args.env_vars.map(k=>process.env[k]?'set':'missing')})}]}} async close(){} }"}:next(url,context)}
});
await import(new URL('./src/run-seat-aiterm-launch.mjs', 'file://' + process.env.ROOT + '/').href);
`
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', bootstrap], {
    input: JSON.stringify({ command: 'fixture-only', args: [], ...request }), encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: '/home/server', ROOT: new URL('..', import.meta.url).pathname.replace(/\/$/, '') },
  })
  if (result.status !== 0) return { failed: result.stderr.trim() }
  const response = JSON.parse(result.stdout)
  return response.error ? { refused: response.error } : JSON.parse(response.result.content[0].text)
}

const terminal = { ref: '725ca83c-f52f-4036-9390-8d9e4c482f14', target: { host: '192.168.1.12', user: 'kite', port: 22 }, trustRevision: 'r1', credentialRevision: 'c1' }

test('terminal launch: terminal cwd accepted and only the named private env crosses, value never in output', () => {
  const result = launch({ launch: { cwd: '/Users/kite/work', terminal }, privateEnvNames: ['BELLTEAM_MCP_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'],
    privateEnv: { BELLTEAM_MCP_TOKEN: 'seat-token-value' }, claudeLogin: '2nd' })
  assert.deepEqual(result, { cwd: '/Users/kite/work', terminal, env_vars: ['BELLTEAM_MCP_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'], set: ['set', 'set'] })
})

test('terminal launch: a Windows terminal folder (native X:\\ form) is accepted; malformed Windows forms are refused', () => {
  const base = { launch: { cwd: 'C:\\Users\\kite_\\Developer\\bellteam', terminal }, privateEnvNames: ['BELLTEAM_MCP_TOKEN'], privateEnv: { BELLTEAM_MCP_TOKEN: 'v' } }
  assert.equal(launch(base).cwd, 'C:\\Users\\kite_\\Developer\\bellteam')
  for (const cwd of ['C:/Users/kite_', 'C:Users', 'C:\\Users\\..\\x'])
    assert.equal(launch({ ...base, launch: { cwd, terminal } }).refused?.code, 'SEAT_LAUNCH_ARGUMENTS', cwd)
})

test('terminal launch: malformed or missing private env fails before Aiterm; local launch unchanged', () => {
  const base = { launch: { cwd: '/Users/kite/work', terminal }, privateEnvNames: ['BELLTEAM_MCP_TOKEN'], privateEnv: { BELLTEAM_MCP_TOKEN: 'v' } }
  for (const bad of [{ ...base, privateEnvNames: undefined }, { ...base, privateEnvNames: [] }, { ...base, privateEnvNames: ['BAD-NAME'] },
    { ...base, privateEnv: { OTHER: 'v' } }, { ...base, privateEnv: { BELLTEAM_MCP_TOKEN: '' } }, { ...base, privateEnv: {} },
    { ...base, privateEnvNames: ['CLAUDE_CODE_OAUTH_TOKEN'], privateEnv: { CLAUDE_CODE_OAUTH_TOKEN: 'x' } },
    { ...base, launch: { cwd: 'relative', terminal } }, { ...base, launch: { cwd: '/x', terminal, env_vars: [] } },
    { launch: { cwd: '/srv/member' }, privateEnv: { BELLTEAM_MCP_TOKEN: 'v' } }, { launch: { cwd: '/Users/kite/work' } }])
    assert.deepEqual(launch(bad).refused, { message: 'SEAT_LAUNCH_ARGUMENTS', code: 'SEAT_LAUNCH_ARGUMENTS', effect: 'not_started' }, JSON.stringify(bad))
  const local = launch({ launch: { cwd: '/srv/member' } })
  assert.equal(local.cwd, '/srv/member'); assert.ok(local.env_vars.includes('PATH') && local.env_vars.includes('HOME'))
})

test('a532b2s2g: a launch on the remote route is a terminal launch: the other machine\'s folder and only the named private env cross', () => {
  const remote = { host: '192.168.1.12', user: 'kite', port: 22, ssh: { known_hosts_file: '/k', identity_agent: '/a', strict_host_key: true } }
  const request = { launch: { cwd: '/Users/kite/work', remote }, privateEnvNames: ['BELLTEAM_MCP_TOKEN', 'ANOTHER_PRIVATE_NAME'], privateEnv: { BELLTEAM_MCP_TOKEN: 'v', ANOTHER_PRIVATE_NAME: '41001' } }
  assert.deepEqual(launch(request), { cwd: '/Users/kite/work', remote, env_vars: ['BELLTEAM_MCP_TOKEN', 'ANOTHER_PRIVATE_NAME'], set: ['set', 'set'] })
  // The same refusals as a terminal launch: no private env, an env_vars of its own, a relative folder.
  for (const bad of [{ ...request, privateEnvNames: undefined }, { ...request, launch: { cwd: '/x', remote, env_vars: [] } }, { ...request, launch: { cwd: 'relative', remote } }])
    assert.equal(launch(bad).refused?.code, 'SEAT_LAUNCH_ARGUMENTS', JSON.stringify(bad))
})

test('seat-clones s2: a clone launch runs in the clone folder with the three names; neither part is accepted alone', () => {
  const cloneEnv = { THROUGHLINE_SESSION_KIND: 'clone', THROUGHLINE_CLONE_ID: '0123456789ab', THROUGHLINE_PROJECT_PATH: '/srv/member' }
  const cwd = '/srv/member/work/.clones/0123456789ab'
  const result = launch({ launch: { cwd }, cloneEnv })
  assert.equal(result.cwd, cwd)
  assert.ok(Object.keys(cloneEnv).every(name => result.env_vars.includes(name) && result.set[result.env_vars.indexOf(name)] === 'set'))
  for (const bad of [{ launch: { cwd } }, { launch: { cwd: '/srv/member' }, cloneEnv }, { launch: { cwd }, cloneEnv: { ...cloneEnv, PATH: '/x' } },
    { launch: { cwd }, cloneEnv: { ...cloneEnv, THROUGHLINE_PROJECT_PATH: '/srv/other' } },
    { launch: { cwd: '/srv/member/work/.clones/..' }, cloneEnv: { ...cloneEnv, THROUGHLINE_CLONE_ID: '..' } },
    { launch: { cwd, terminal }, cloneEnv, privateEnvNames: ['BELLTEAM_MCP_TOKEN'], privateEnv: { BELLTEAM_MCP_TOKEN: 'v' } }])
    assert.equal(launch(bad).refused?.code, 'SEAT_LAUNCH_ARGUMENTS', JSON.stringify(bad))
})

test('seat-clones s2: AitermClient accepts cloneEnv only for a local agent_launch into that clone folder', async () => {
  const client = new AitermClient({ command: 'fixture-only', args: [], seatProject: '/srv/member' })
  const cloneEnv = { THROUGHLINE_SESSION_KIND: 'clone', THROUGHLINE_CLONE_ID: '0123456789ab', THROUGHLINE_PROJECT_PATH: '/srv/member' }
  const cwd = '/srv/member/work/.clones/0123456789ab', options = { launchProject: '/srv/member', cloneEnv }
  for (const [name, args, extra] of [['pty_send', { cwd }, options], ['agent_launch', { cwd: cwd + '/x' }, options],
    ['agent_launch', { cwd: '/srv/member' }, options], ['agent_launch', { cwd, remote: {} }, options],
    ['agent_launch', { cwd }, { ...options, cloneEnv: { ...cloneEnv, EXTRA: '1' } }], ['agent_launch', { cwd }, { cloneEnv }]])
    await assert.rejects(client.call(name, args, extra), { code: 'SEAT_LAUNCH_ARGUMENTS', effect: 'not_started' })
  // Accepted: the guard passes and the call reaches the seat process, which cannot run here.
  await assert.rejects(client.call('agent_launch', { cwd }, options), error => error.code !== 'SEAT_LAUNCH_ARGUMENTS')
})
