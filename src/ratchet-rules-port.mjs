// Client of Guilty's contracted port "bellteam.ratchet-rules.v1 (ratchet)": the CLI is the only way to the prohibition rules (never the files).
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const RATCHET_RULES_CLI = '/srv/bellteam/shared/tools/ratchet/current/bin/bellteam-ratchet-rules.mjs'
// The public server image has no shared tools folder, so it ships Ratchet with the app.
export const BUNDLED_RATCHET_RULES_CLI = fileURLToPath(new URL('../integrations/ratchet/bin/bellteam-ratchet-rules.mjs', import.meta.url))

export function ratchetRulesCli(env = process.env, exists = existsSync) {
  return env.BELLTEAM_RATCHET_RULES_CLI || (exists(RATCHET_RULES_CLI) ? RATCHET_RULES_CLI : BUNDLED_RATCHET_RULES_CLI)
}

export function createRatchetRulesPort({ cli = ratchetRulesCli(), node = process.execPath, timeoutMs = 20000 } = {}) {
  // The bundled CLI lists the in-house BellTeam rules unless told it runs on a public install.
  // An explicitly set profile wins.
  const call = (args, text = '') => new Promise((resolve, reject) => {
    const env = cli === BUNDLED_RATCHET_RULES_CLI ? { BELLTEAM_RATCHET_PROFILE: 'public', ...process.env } : process.env
    const child = spawn(node, [cli, ...args], { stdio: ['pipe', 'pipe', 'ignore'], env })
    let out = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.stdout.on('data', chunk => { out += chunk })
    child.on('error', error => { clearTimeout(timer); reject(error) })
    child.on('close', () => {
      clearTimeout(timer)
      try { resolve(JSON.parse(out)) } catch { reject(new Error('RATCHET_RULES_PORT_FAILED')) }
    })
    child.stdin.on('error', () => {})
    child.stdin.end(text)
  })
  return {
    get: () => call(['get']),
    validate: text => call(['validate'], text),
    put: (text, expect) => call(['put', '--expect', expect], text),
  }
}
