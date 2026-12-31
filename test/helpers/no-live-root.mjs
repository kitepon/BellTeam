// Tests never use the live BellTeam root (README "Test isolation from the live root"). The diagram gate writes under it, so it must be a real folder.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = process.env.BELLTEAM_ROOT = mkdtempSync(join(tmpdir(), 'bellteam-test-root-'))
process.on('exit', () => rmSync(root, { recursive: true, force: true }))
