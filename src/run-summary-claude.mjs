// current-work.md "Summary workers": runs as the seat user. Only the slot name is in argv; the login goes into the CLI's environment only.
import { spawn } from 'node:child_process'
import { accountLoginEnvironment } from './aiterm-client.mjs'

const [slot, command, ...args] = process.argv.slice(2)
const child = spawn(command, args, { stdio: 'inherit', env: { ...process.env, ...await accountLoginEnvironment(slot) } })
child.on('error', () => process.exit(1))
child.on('exit', code => process.exit(code ?? 1))
