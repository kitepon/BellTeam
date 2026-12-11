#!/usr/bin/env node
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const normalizePath = value => String(value).replaceAll('\\', '/').replace(/^\.\//u, '').replace(/\/+$/u, '')

export async function loadModuleManifests(repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')) {
  const modulesRoot = join(resolve(repoRoot), 'docs', 'architecture', 'modules')
  const entries = await readdir(modulesRoot, { withFileTypes: true })
  const manifests = {}
  for (const entry of entries.filter(item => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const manifest = JSON.parse(await readFile(join(modulesRoot, entry.name, 'module.json'), 'utf8'))
    manifests[entry.name] = manifest
  }
  return manifests
}

export function resolveFileOwners(filePath, manifests) {
  const target = normalizePath(filePath)
  if (!target) return []
  let bestLength = -1
  let matches = []
  for (const [moduleId, manifest] of Object.entries(manifests)) {
    const entries = [
      ...(manifest.source ?? []).map(entry => ({ entry, kind: 'source' })),
      ...(manifest.parentSource ?? []).map(entry => ({ entry, kind: 'parentSource' })),
    ]
    for (const { entry, kind } of entries) {
      const prefix = normalizePath(entry)
      if (!prefix) continue
      if (target === prefix || target.startsWith(`${prefix}/`)) {
        const specificity = target === prefix ? prefix.length + 1 : prefix.length
        if (specificity > bestLength) {
          bestLength = specificity
          matches = [{ module: moduleId, title: manifest.title, owner: manifest.owner, botId: manifest.botId ?? null, via: kind }]
        } else if (specificity === bestLength && !matches.some(item => item.module === moduleId)) {
          matches.push({ module: moduleId, title: manifest.title, owner: manifest.owner, botId: manifest.botId ?? null, via: kind })
        }
      }
    }
  }
  if (matches.length > 0) return matches
  const docMatch = /^docs\/architecture\/modules\/([^/]+)(?:\/|$)/u.exec(target)
  if (docMatch && Object.hasOwn(manifests, docMatch[1])) {
    const mod = docMatch[1]
    const manifest = manifests[mod]
    return [{ module: mod, title: manifest.title, owner: manifest.owner, botId: manifest.botId ?? null, via: 'module-docs' }]
  }
  return []
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2)
  let repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
  let asJson = false
  const files = []
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--repo' && i + 1 < argv.length) repoRoot = argv[++i]
    else if (argv[i].startsWith('--repo=')) repoRoot = argv[i].slice('--repo='.length)
    else if (argv[i] === '--json') asJson = true
    else files.push(argv[i])
  }
  const manifests = await loadModuleManifests(repoRoot)
  const results = files.map(file => ({ file: normalizePath(file), owners: resolveFileOwners(file, manifests) }))
  if (asJson) {
    process.stdout.write(`${JSON.stringify(results, null, 2)}\n`)
  } else {
    for (const { file, owners } of results) {
      if (!owners.length) process.stdout.write(`${file}\tNO OWNER\n`)
      else process.stdout.write(`${file}\t${owners.map(o => `${o.module} (${o.owner}${o.botId ? ` ${o.botId}` : ''})`).join(', ')}\n`)
    }
  }
  if (results.some(item => item.owners.length === 0)) process.exitCode = 1
}
