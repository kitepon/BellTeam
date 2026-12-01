#!/usr/bin/env node
// BellTeam Ratchet evaluator: node bellteam-ratchet.mjs hook <harness>   (native PreToolUse hook stdin -> advice on stdout)
// Rules: ../rules/bellteam-rules.md, pinned binary: ./ratchet. Always exits 0: an unavailable evaluator lets the tool call run.
// Persists nothing: state and config live in a per-call temp dir removed afterwards (upstream would log tool commands).
// Non-Git cwd: upstream is silent outside a repo, so evaluation runs in a throwaway marker repo; the tool call keeps its real cwd.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const bin = process.env.BELLTEAM_RATCHET_BIN || join(here, 'ratchet')
const rules = resolve(here, '..', 'rules', 'bellteam-rules.md')
const harness = process.argv[3] || 'claude'

const inGit = (d) => { for (let p = resolve(d); ; p = dirname(p)) { if (existsSync(join(p, '.git'))) return true; if (p === dirname(p)) return false } }

// Upstream matches one simple command at a time, so a polling loop is not seen whole. Evaluation only: a loop that repeats an
// external lookup with sleep is shown to the rules as the marker command bellteam-poll-loop. The tool call itself is untouched.
// shortcut: text heuristic, not a shell parse; extend LOOKUP when a new registry or CI client shows up in a real loop.
const LOOP = /\b(for|while|until)\b[\s\S]*\bdo\b[\s\S]*\bsleep\s+\d[\s\S]*\bdone\b/
const LOOKUP = /\b(npm\s+(view|info|show)|pnpm\s+(view|info)|yarn\s+info|pip\s+(index|download)|gh\s+(run|pr|release|api|workflow)|curl|wget|docker\s+(manifest|pull))\b/
const asMarker = (c) => typeof c === 'string' && LOOP.test(c) && LOOKUP.test(c)

let tmp
try {
  const raw = readFileSync(0, 'utf8')
  const input = JSON.parse(raw)
  tmp = mkdtempSync(join(tmpdir(), 'bt-ratchet-'))
  mkdirSync(join(tmp, 'cfg')); writeFileSync(join(tmp, 'cfg', 'user-guidance'), rules + '\n')
  const t = input.tool_input
  if (asMarker(t?.command)) t.command = 'bellteam-poll-loop'
  if (asMarker(input.command)) input.command = 'bellteam-poll-loop'
  let payload = JSON.stringify(input)
  if (!inGit(input.cwd || process.cwd())) {
    mkdirSync(join(tmp, 'root', '.git'), { recursive: true })
    payload = JSON.stringify({ ...input, cwd: join(tmp, 'root') })
  }
  const r = spawnSync(bin, ['hook', 'PreToolUse', '--harness', harness], {
    input: payload, encoding: 'utf8', timeout: 4000, cwd: join(tmp, 'cfg'),
    env: { ...process.env, RATCHET_CONFIG_DIR: join(tmp, 'cfg'), RATCHET_STATE_DIR: join(tmp, 'state'), RATCHET_BIN: bin },
  })
  if (r.status === 0 && r.stdout) process.stdout.write(r.stdout)
} catch {} finally { if (tmp) rmSync(tmp, { recursive: true, force: true }) }
