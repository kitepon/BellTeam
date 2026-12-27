// Skills the body's gates point seats at (send-gate, add-gate) ship in the image and are placed under shared tools, as the seat user.
// A folder without our marker is the install's own copy and is never touched.
import { access, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SOURCE = fileURLToPath(new URL('../integrations/', import.meta.url))
const MARKER = '.bellteam-bundled'
const exists = path => access(path).then(() => true, () => false)
// Replaces the target itself (a symlink is not followed) and readers never see half a file.
async function place(path, data) {
  const temporary = `${path}.${process.pid}.tmp`
  await rm(temporary, { force: true })
  await writeFile(temporary, data, { flag: 'wx' })
  await rename(temporary, path)
}

export async function installBundledSkills(root, { source = SOURCE, report = message => process.stderr.write(`${message}\n`) } = {}) {
  const from = join(source, 'assign-owner'), to = join(root, 'shared/tools/assign-owner')
  try {
    if (await exists(join(to, 'SKILL.md')) && !await exists(join(to, MARKER))) return
    await mkdir(to, { recursive: true })
    if ((await lstat(to)).isSymbolicLink()) throw Object.assign(new Error('symlink'), { code: 'ELOOP' })
    await place(join(to, 'who-owns.mjs'), await readFile(join(from, 'who-owns.mjs')))
    // Marked before SKILL.md: a failure in between leaves no SKILL.md (copied again next time), never an unmarked copy that would look like the install's own.
    await place(join(to, MARKER), '')
    await place(join(to, 'SKILL.md'), await readFile(join(from, 'SKILL.md')))
  } catch (error) { report(`BellTeam skills: assign-owner を配置できませんでした（${error.code ?? error.message}）`) }
}
