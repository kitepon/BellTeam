// Run as the seat user by the Body (seat-clones-parent.mjs): one workspace operation, JSON on stdin and stdout.
import { text } from 'node:stream/consumers'
import { runOperation } from './workspace.mjs'

const [op, cloneDir] = process.argv.slice(2)
const input = JSON.parse(await text(process.stdin) || '{}')
process.stdout.write(JSON.stringify(await runOperation(op, cloneDir, input)))
