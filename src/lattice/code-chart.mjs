// Code charts: a chart bound to its product repo, so Lattice's conflict check and code graph read real source
// (docs/architecture/modules/lattice/README.md, Code charts, K7). Zero product repo URLs are hardcoded in commercial code.
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { LATTICE_PROJECT_ID, VALID_NO_CODE_LANE, validRepoBranch, validRepoUrl } from '../lattice-protocol.mjs'

export const CODE_CHARTS_SCHEMA = 'bellteam.code-charts.v1'
const DUE_MS = 120000
const AUTH_FAILURE = /DIAGRAM_REPO_AUTH_FAILED|AUTH_FAILED|Authentication failed|could not read Username|\b401\b|\b403\b/iu
export const ownerOfRepo = repo => typeof repo === 'string' && repo.includes('/') ? repo.split('/')[0].toLowerCase() : null

export function repoSlugOf(url) {
  if (typeof url !== 'string' || !/^https:\/\/github\.com\//iu.test(url)) return null
  const slug = url.replace(/^https:\/\/github\.com\//iu, '').replace(/\.git$/iu, '')
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(slug) ? slug : null
}

function normalizeEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  if (!validRepoUrl(entry.url) || !validRepoBranch(entry.branch)) return null
  if (entry.noCodeLanes !== undefined && (!Array.isArray(entry.noCodeLanes) || !entry.noCodeLanes.every(lane => typeof lane === 'string' && VALID_NO_CODE_LANE.test(lane)))) return null
  const noCodeLanes = Object.freeze([...new Set(entry.noCodeLanes ?? [])])
  return Object.freeze({ url: entry.url, branch: entry.branch, noCodeLanes })
}

function normalizeMap(raw) {
  const out = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [id, entry] of Object.entries(raw)) {
    if (!LATTICE_PROJECT_ID.test(id)) continue
    const clean = normalizeEntry(entry)
    if (clean) out[id] = clean
  }
  return out
}

const isAuthFailure = result => result?.status === 'failed' && AUTH_FAILURE.test(`${result?.failure?.code ?? ''} ${result?.failure?.message ?? ''}`)

// Lattice fast-forwards only from the last accepted tip, never resets or forces (K7). Self-exit: a failed sync logs one line
// and the next seat run 120 s later asks again.
export function createCodeCharts({ cli, root = process.env.BELLTEAM_ROOT ?? '/srv/bellteam', stateDir = join(root, 'state', 'lattice-module'), charts, now = () => Date.now(), log = () => {}, dueMs = DUE_MS }) {
  const file = join(stateDir, 'code-charts.json')
  const staticCharts = charts ? Object.freeze(normalizeMap(charts)) : null
  const last = new Map(), bound = new Map(), needsCredential = new Set(), publicCharts = new Set()
  let cachedKey = null, cachedMap = staticCharts ?? {}, loggedBadKey = null

  function loadMap() {
    if (staticCharts) return staticCharts
    let stat
    try {
      stat = lstatSync(file)
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes(error?.code)) { cachedKey = null; cachedMap = {}; loggedBadKey = null; return cachedMap }
      const key = `err:${error?.code ?? 'EIO'}`
      if (loggedBadKey !== key) { log(`lattice-code-charts invalid ${error?.code ?? 'EIO'}`); loggedBadKey = key }
      return {}
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      const key = `type:${stat.ino}:${stat.mtimeMs}`
      if (loggedBadKey !== key) { log('lattice-code-charts invalid NOT_A_FILE'); loggedBadKey = key }
      return {}
    }
    const key = `${stat.ino}:${stat.mtimeMs}:${stat.size}`
    if (key === cachedKey) return cachedMap
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (parsed?.schema !== CODE_CHARTS_SCHEMA || !parsed.charts || typeof parsed.charts !== 'object' || Array.isArray(parsed.charts)) {
        if (loggedBadKey !== key) { log('lattice-code-charts invalid BAD_SCHEMA'); loggedBadKey = key }
        return {}
      }
      const next = {}
      for (const [id, entry] of Object.entries(parsed.charts)) {
        if (!LATTICE_PROJECT_ID.test(id)) continue
        const clean = normalizeEntry(entry)
        if (!clean) {
          if (loggedBadKey !== key) { log(`lattice-code-charts invalid BAD_ENTRY_${id}`); loggedBadKey = key }
          continue
        }
        next[id] = clean
      }
      cachedKey = key; cachedMap = next; loggedBadKey = null
      return cachedMap
    } catch {
      if (loggedBadKey !== key) { log('lattice-code-charts invalid BAD_JSON'); loggedBadKey = key }
      return {}
    }
  }

  function writeMap(next) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`
    const fd = openSync(temp, 'wx', 0o600)
    try {
      try { writeFileSync(fd, JSON.stringify({ schema: CODE_CHARTS_SCHEMA, charts: next }, null, 2) + '\n') } finally { closeSync(fd) }
      renameSync(temp, file)
    } catch (error) { rmSync(temp, { force: true }); throw error }
    cachedKey = null
    loadMap()
  }

  const get = id => {
    const map = loadMap()
    return Object.hasOwn(map, id) ? map[id] : null
  }
  const repoOf = id => {
    const entry = get(id)
    return entry ? repoSlugOf(entry.url) : null
  }
  const isDue = id => now() - (last.get(id) ?? -Infinity) >= dueMs
  const needsAuth = id => {
    const repo = repoOf(id)
    return Boolean(repo && isDue(id) && (needsCredential.has(id) || !publicCharts.has(id)))
  }

  return {
    ids: () => Object.keys(loadMap()),
    get,
    isCode: id => get(id) !== null,
    repoOf,
    needsAuth,
    needsCredentialIds: () => [...needsCredential].filter(id => get(id) !== null && isDue(id)),
    pendingAuthRepos: () => [...needsCredential].filter(id => isDue(id)).map(repoOf).filter(Boolean),
    set(id, spec) {
      if (!LATTICE_PROJECT_ID.test(id)) throw Object.assign(new Error('LATTICE_PROJECT_INVALID'), { code: 'LATTICE_PROJECT_INVALID', status: 400 })
      const clean = normalizeEntry(spec)
      if (!clean) throw Object.assign(new Error('LATTICE_INVALID'), { code: 'LATTICE_INVALID', status: 400 })
      const next = { ...loadMap(), [id]: clean }
      writeMap(next)
      bound.delete(id); last.delete(id); needsCredential.delete(id); publicCharts.delete(id)
      return clean
    },
    remove(id) {
      if (!LATTICE_PROJECT_ID.test(id)) throw Object.assign(new Error('LATTICE_PROJECT_INVALID'), { code: 'LATTICE_PROJECT_INVALID', status: 400 })
      const current = loadMap()
      if (Object.hasOwn(current, id)) {
        const next = { ...current }
        delete next[id]
        writeMap(next)
      }
      bound.delete(id); last.delete(id); needsCredential.delete(id); publicCharts.delete(id)
      return null
    },
    // Before a seat run on a code chart; at most once per dueMs. Never throws: the seat command runs on the checkout as it is.
    // `tokens` is an optional Map<githubOwnerLower, token> pre-fetched while the root RPC was active (never pass a live RPC effect here).
    async maintain(id, tokens = null, signal) {
      const entry = get(id)
      if (!entry || !isDue(id) || signal?.aborted) return null
      last.set(id, now())
      const bindingKey = `${entry.url}\n${entry.branch}\n${entry.noCodeLanes.join(',')}`
      const repo = repoSlugOf(entry.url)
      const token = repo && tokens instanceof Map ? tokens.get(ownerOfRepo(repo)) ?? null : null
      try {
        if (bound.get(id) !== bindingKey) {
          await cli.repoBind(id, entry.url, entry.branch, signal)
          if (entry.noCodeLanes.length) await cli.setNoCodeLanes(id, entry.noCodeLanes, signal)
          bound.set(id, bindingKey)
        }
        let result
        if (needsCredential.has(id) && repo && token !== null) {
          result = await cli.repoSync(id, token, repo, signal)
          if (result?.status === 'current' || result?.status === 'synced') needsCredential.delete(id)
        } else {
          result = await cli.repoSync(id, null, null, signal)
          if (result?.status === 'current' || result?.status === 'synced') {
            publicCharts.add(id); needsCredential.delete(id)
          } else if (isAuthFailure(result) && repo && !signal?.aborted) {
            if (token !== null) {
              result = await cli.repoSync(id, token, repo, signal)
              if (result?.status === 'current' || result?.status === 'synced') needsCredential.delete(id)
              else if (!signal?.aborted) needsCredential.add(id)
            } else {
              needsCredential.add(id)
              log(`lattice-code ${id} auth-no-token ${repo}`)
            }
          }
        }
        if (signal?.aborted) return null
        const status = typeof result?.status === 'string' ? result.status : 'failed'
        if (!['current', 'synced'].includes(status)) log(`lattice-code ${id} ${status}${result?.failure?.step ? ` ${result.failure.step}` : ''}`)
        return status
      } catch (error) {
        if (signal?.aborted) return null
        log(`lattice-code ${id} ${error.code ?? 'LATTICE_CODE_FAILED'}`); return 'failed'
      }
    },
  }
}
