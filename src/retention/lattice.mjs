// docs/architecture/modules/runtime/data-retention.md "lattice (archived plans)". The `lattice` data owner: one item is one archived plan of
// one chart. Only Lattice reads or writes its Store; this side packs the export directory the port filled.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, rm, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

const SPARE_BYTES = 1024 ** 3
const failure = code => Object.assign(new Error(code), { code })
const freeBytes = async path => { const info = await statfs(path); return info.bavail * info.bsize }

export function createLatticeRetention({ root, port, free = freeBytes }) {
  const scratch = join(root, 'state/retention/lattice-export'), listed = new Map()

  // Reproducible packing; a tar that failed must never pass for a whole archive.
  function pack(directory) {
    const child = spawn('tar', ['--zstd', '--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner', '-C', directory, '-cf', '-', '.'], { stdio: ['ignore', 'pipe', 'ignore'] })
    const out = new PassThrough()
    child.stdout.pipe(out, { end: false })
    const exit = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve) })
    exit.then(code => code === 0 ? out.end() : out.destroy(failure('RETENTION_PACK_FAILED')), error => out.destroy(error))
    out.once('close', () => { child.kill(); exit.catch(() => {}).then(() => rm(directory, { recursive: true, force: true })).catch(() => {}) })
    return out
  }

  return {
    kind: 'lattice',
    async list({ before, failed }) {
      await rm(scratch, { recursive: true, force: true })
      listed.clear()
      const { project_ids: projects } = await port.charts()
      const found = []
      for (const projectId of projects) {
        let items
        try { ({ items } = await port.list({ project_id: projectId, before: before.toISOString() })) }
        catch (error) { failed(projectId, error.code ?? error.message); continue }
        for (const item of items) {
          listed.set(item.item_id, { bytes: item.bytes, in_git: item.in_git })
          found.push({ item_id: item.item_id })
        }
      }
      return found
    },
    async export(itemId) {
      await mkdir(scratch, { recursive: true, mode: 0o700 })
      if (await free(scratch) < listed.get(itemId).bytes + SPARE_BYTES) throw failure('RETENTION_SCRATCH_FULL')
      const directory = join(scratch, randomUUID())
      try {
        const { digest } = await port.export({ item_id: itemId, to: directory })
        return { name: `${itemId.split('#')[1]}.tar.zst`, stream: pack(directory), proof: digest }
      } catch (error) {
        await rm(directory, { recursive: true, force: true })
        throw error
      }
    },
    async remove(itemId, { mode, proof, before }) {
      // Delete mode hands Lattice the run's period, which it checks again under its own lock.
      const request = { item_id: itemId, in_git: listed.get(itemId).in_git, ...mode === 'move' ? { digest: proof } : { before: before.toISOString() } }
      try { return (await port.remove(request)).outcome }
      catch {
        // The answer may have been lost after the removal: ask once more. "gone" with our own copy is our removal.
        const again = await port.remove(request)
        const ours = again.outcome === 'gone' && (mode === 'move' ? again.digest === proof : again.state === 'deleted')
        return ours ? 'removed' : again.outcome
      }
    },
  }
}
