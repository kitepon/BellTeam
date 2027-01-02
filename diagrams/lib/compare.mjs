// Asks Lattice where the drawn connections and the code of a commit differ.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { git } from './git.mjs'

const LATTICE = fileURLToPath(new URL('../node_modules/@quolu/lattice/bin/lattice.mjs', import.meta.url))

export function runLattice(args) {
  const { status, stdout, stderr, error } = spawnSync(process.execPath, [LATTICE, ...args, '--json'], { encoding: 'utf8', maxBuffer: 2 ** 30 })
  let answer
  try { answer = JSON.parse(stdout) } catch {}
  if (error || status !== 0 || !answer) throw new Error(`lattice ${args.slice(0, 2).join(' ')} failed: ${error?.message ?? (answer ? `${answer.code} ${answer.message}` : (stderr || stdout).trim().slice(0, 2000))}`)
  return answer
}

const alive = pid => { try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' } }

/** One checkout that moves from commit to commit, so Lattice's index is brought forward and not built again. It is as large as the repository, so it goes when the run ends. */
export async function withCheckout(repo, use) {
  const shared = resolve(repo, git(repo, ['rev-parse', '--git-common-dir']).trim()), kept = join(shared, 'diagrams'), lock = join(kept, 'pid')
  let directory = kept
  mkdirSync(kept, { recursive: true })
  const take = () => { try { writeFileSync(lock, String(process.pid), { flag: 'wx' }); return true } catch (error) { if (error.code === 'EEXIST') return false; throw error } }
  if (!take()) {
    if (!alive(Number(readFileSync(lock, 'utf8')) || 0)) rmSync(lock, { force: true }) // its process is gone
    if (!take()) directory = mkdtempSync(join(tmpdir(), 'diagrams-checkout-'))
  }
  const checkout = join(directory, 'checkout')
  try {
    rmSync(checkout, { recursive: true, force: true }) // left by a run that was killed
    git(repo, ['clone', '-q', '--shared', '--no-checkout', repo, checkout])
    writeFileSync(join(checkout, '.git', 'objects', 'info', 'alternates'), `${join(shared, 'objects')}\n`) // git ignores --shared for a shallow clone, and later commits would be missing
    return await use({
      path: checkout,
      moveTo: commit => { git(checkout, ['-c', 'advice.detachedHead=false', 'checkout', '-q', '--force', '--detach', commit]); git(checkout, ['clean', '-qfd']) },
      compare: model => {
        const file = join(directory, 'model.json')
        writeFileSync(file, JSON.stringify(model))
        return runLattice(['diagrams', 'compare', '--model', file, '--path', checkout])
      },
      touched: (from, to) => runLattice(['sensor', 'touched', from, to, '--path', checkout]).touched.map(one => `${one.path}#${one.symbol}`),
    })
  } finally {
    rmSync(directory === kept ? checkout : directory, { recursive: true, force: true })
    if (directory === kept) rmSync(lock, { force: true }) // last, so that no other run starts in a checkout that is being removed
  }
}
