// Skills the body's gates point seats at (send-gate, add-gate) ship in the image and are placed under shared tools, as the seat user.
// A folder without our marker is the install's own copy and is never touched.
import { access, copyFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SOURCE = fileURLToPath(new URL('../integrations/', import.meta.url))
const MARKER = '.bellteam-bundled'
const exists = path => access(path).then(() => true, () => false)

export async function installBundledSkills(root, { source = SOURCE, report = message => process.stderr.write(`${message}\n`) } = {}) {
  const from = join(source, 'assign-owner'), to = join(root, 'shared/tools/assign-owner')
  try {
    if (await exists(join(to, 'SKILL.md')) && !await exists(join(to, MARKER))) return
    await mkdir(to, { recursive: true })
    await writeFile(join(to, MARKER), '')
    for (const name of ['who-owns.mjs', 'SKILL.md']) await copyFile(join(from, name), join(to, name))
  } catch (error) { report(`BellTeam skills: assign-owner を配置できませんでした（${error.code ?? error.message}）`) }
}
