// Client of Guilty's contracted port "bellteam.ratchet-rules.v1 (ratchet)": the CLI is the only way to the prohibition rules (never the files).
import { spawn } from 'node:child_process'

export const RATCHET_RULES_CLI = '/srv/bellteam/shared/tools/ratchet/current/bin/bellteam-ratchet-rules.mjs'

export function createRatchetRulesPort({ cli = process.env.BELLTEAM_RATCHET_RULES_CLI || RATCHET_RULES_CLI, node = process.execPath, timeoutMs = 20000 } = {}) {
  const call = (args, text = '') => new Promise((resolve, reject) => {
    const child = spawn(node, [cli, ...args], { stdio: ['pipe', 'pipe', 'ignore'] })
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
