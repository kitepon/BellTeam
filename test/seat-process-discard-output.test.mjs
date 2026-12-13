import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createSeatProcessRunner } from '../src/seat-process.mjs'

// A long-lived seat command (the terminal key holder) must not be killed by the cumulative size of its own output (SEAT_BUFFER_EXCEEDED, BugHub e99c95e8).
test('seat command: output beyond maxBuffer kills the command, unless discardOutput says the output is never read', async () => {
  const { mkdtemp, writeFile, chmod } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const fixture = new URL('./fixtures/seat-identity-1000.mjs', import.meta.url).href
  const bin = await mkdtemp(join(tmpdir(), 'bellteam-fake-sudo-'))
  // Stand-in for the privileged entry: run the wrapper (as seat uid 1000, which a CI runner is not) with the node of this run.
  await writeFile(join(bin, 'sudo'), `#!/bin/sh\nshift 3\nwhile [ "$1" != "--" ]; do shift; done\nshift\nshift\nexec ${process.execPath} --import ${fixture} "$@"\n`)
  await chmod(join(bin, 'sudo'), 0o755)
  // The fixed PATH of the seat command would find the host's real sudo, so the stand-in is injected.
  {
    const run = createSeatProcessRunner('/tmp', { spawn: (command, args, options) => spawn(command === 'sudo' ? join(bin, 'sudo') : command, args, options) })
    const noisy = 'i=0; while [ $i -lt 400 ]; do printf "%0200d\\n" 0; i=$((i+1)); done'
    await assert.rejects(run('sh', ['-c', noisy], { maxBuffer: 1024 }), { code: 'SEAT_BUFFER_EXCEEDED' })
    assert.deepEqual(await run('sh', ['-c', noisy], { maxBuffer: 1024, discardOutput: true }), { stdout: '', stderr: '' })
    assert.throws(() => run('true', [], { discardOutput: 'yes' }), { code: 'SEAT_DISCARD_INVALID' })
  }
})
