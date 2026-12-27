#!/usr/bin/env node
// Contracted port for the BellTeam Ratchet prohibition rules (docs/architecture/modules/ratchet/README.md, port "rules").
//   get                    -> built-in rules (read-only) + the editable custom rules text, hash and parsed summaries
//   validate               -> text on stdin; checks only
//   put [--expect <hash>]  -> text on stdin; validates, then replaces the custom file atomically (keeps one .prev)
// Every answer is one JSON object on stdout; exit 0 when the command ran (see "ok"), 2 for a usage or internal error.
// The hooks read the custom file on every call (config/user-guidance lists it), so a saved change applies to the next tool call.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const custom = process.env.BELLTEAM_RATCHET_CUSTOM_RULES || '/srv/bellteam/state/ratchet-rules/custom-rules.md'
// public profile: there are no built-in rules, only the Owner's custom ones
const builtin = process.env.BELLTEAM_RATCHET_PROFILE === 'public' ? null : join(here, '..', 'rules', 'bellteam-rules.md')
const bin = process.env.BELLTEAM_RATCHET_BIN || join(here, 'ratchet')
const MAX = 64 * 1024
const LEVELS = ['shadow', 'warn', 'enforce'] // "ask" would prompt inside unattended seats
const WHENS = ['run', 'write', 'read'] // commit/finish/kind: blocks can run commands or need git state
const sha = (s) => createHash('sha256').update(s).digest('hex')
const readText = (p) => p && existsSync(p) ? readFileSync(p, 'utf8') : null

export function parseRules(text) { // shorthand rule blocks only: { id, level, when, say, fix, ok[], bad[], line }
  const rules = []; let heading = '', block = null
  text.split('\n').forEach((raw, i) => {
    const line = raw.replace(/\r$/, '')
    if (!block) {
      const h = line.match(/^#{1,6}\s+(.*)$/); if (h) heading = h[1]
      if (/^```rule\s*$/.test(line)) block = { line: i + 1, keys: {}, ok: [], bad: [], heading }
    } else if (/^```\s*$/.test(line)) {
      const k = block.keys
      rules.push({ id: k.id || block.heading.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''), level: k.level || 'shadow', when: k.when || '', say: k.say || '', fix: k.fix || '',
        match: k.deny || k.pattern || k.require || '', ok: block.ok, bad: block.bad, line: block.line, keys: Object.keys(k) })
      block = null
    } else {
      const m = line.match(/^([a-z_]+):\s?(.*)$/); if (!m) return
      if (m[1] === 'ok' || m[1] === 'bad') block[m[1]].push(m[2]); else block.keys[m[1]] = m[2]
    }
  })
  return rules
}

export function validate(text) {
  const errors = []; const err = (code, message, line = null) => errors.push({ code, line, message })
  if (Buffer.byteLength(text) > MAX) return { ok: false, errors: [{ code: 'TOO_LARGE', line: null, message: 'more than 64 KiB' }], rules: [] }
  if (text.includes('\0')) return { ok: false, errors: [{ code: 'BAD_TEXT', line: null, message: 'contains a NUL byte' }], rules: [] }
  const rules = parseRules(text)
  const taken = new Set(parseRules(readText(builtin) ?? '').map(r => r.id)); const seen = new Set()
  for (const r of rules) {
    if (!r.id) err('NO_ID', 'a rule has no id (add a heading above the block or id:)', r.line)
    else if (taken.has(r.id)) err('DUPLICATE_ID', `id "${r.id}" is a built-in rule or defined twice; built-in rules win`, r.line)
    seen.add(r.id); if (r.id) taken.add(r.id)
    if (!WHENS.includes(r.when)) err('WHEN', `when must be one of ${WHENS.join(', ')}`, r.line)
    if (!LEVELS.includes(r.level)) err('LEVEL', `level must be one of ${LEVELS.join(', ')}`, r.line)
    if (r.keys.some(k => ['kind', 'check', 'command', 'ci'].includes(k))) err('NOT_ALLOWED', 'kind/check/command keys are not allowed in custom rules', r.line)
    if (r.level === 'enforce' && !(r.say && r.fix)) err('ENFORCE_NEEDS_RECOVERY', 'a blocking rule needs say: (the protection) and fix: (the recovery route)', r.line)
  }
  const dir = mkdtempSync(join(tmpdir(), 'bt-rules-'))
  try {
    writeFileSync(join(dir, 'rules.md'), text)
    const r = spawnSync(bin, ['lint', 'rules.md', '--json'], { cwd: dir, encoding: 'utf8', timeout: 10000, env: { ...process.env, XDG_STATE_HOME: '/dev/null', RATCHET_CONFIG_DIR: join(dir, 'none') } })
    let out; try { out = JSON.parse(r.stdout) } catch { throw new Error('ratchet lint gave no JSON') }
    for (const d of out.diagnostics ?? []) if (d.severity === 'error') err(d.code, d.message, d.line)
  } finally { rmSync(dir, { recursive: true, force: true }) }
  return { ok: errors.length === 0, errors, rules }
}

const summary = (r) => ({ id: r.id, level: r.level, when: r.when, say: r.say, fix: r.fix, match: r.match, ok: r.ok, bad: r.bad })
const state = () => { const t = readText(custom); return { text: t ?? '', hash: t === null ? 'none' : sha(t) } }

function run(cmd, args, stdin) {
  if (cmd === 'get') {
    const b = readText(builtin) ?? '', c = state()
    return { ok: true, schema: 'bellteam.ratchet-rules.v1', builtin: { text: b, rules: parseRules(b).map(summary) }, custom: { ...c, path: custom, rules: parseRules(c.text).map(summary) } }
  }
  if (cmd === 'validate') { const v = validate(stdin()); return { ...v, rules: v.rules.map(summary) } }
  if (cmd === 'put') {
    const i = args.indexOf('--expect'), expect = i >= 0 ? args[i + 1] : null
    const text = stdin(), cur = state()
    if (expect !== null && expect !== cur.hash) return { ok: false, conflict: true, hash: cur.hash, errors: [{ code: 'CONFLICT', line: null, message: 'the rules changed since they were read' }] }
    const v = validate(text); if (!v.ok) return { ...v, rules: v.rules.map(summary) }
    mkdirSync(dirname(custom), { recursive: true, mode: 0o755 })
    if (existsSync(custom)) copyFileSync(custom, custom + '.prev')
    const tmp = custom + '.tmp-' + process.pid; writeFileSync(tmp, text, { mode: 0o644 }); renameSync(tmp, custom)
    return { ok: true, hash: sha(text), rules: v.rules.map(summary) }
  }
  throw new Error('usage: bellteam-ratchet-rules.mjs get | validate | put [--expect <hash>]')
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try { process.stdout.write(JSON.stringify(run(process.argv[2], process.argv.slice(3), () => readFileSync(0, 'utf8'))) + '\n') }
  catch (e) { process.stdout.write(JSON.stringify({ ok: false, error: String(e.message) }) + '\n'); process.exitCode = 2 }
}
