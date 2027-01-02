// Skills the body's gates and common rules point seats at ship in the image and are placed under shared tools, as the seat user.
// A folder without our marker is the install's own copy and is never touched.
import { access, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import machine from './bundled-skill.machine.json' with { type: 'json' }

const SOURCE = fileURLToPath(new URL('../', import.meta.url))
const MARKER = '.bellteam-bundled'
const exists = path => access(path).then(() => true, () => false)
// Replaces the target itself (a symlink is not followed) and readers never see half a file.
async function place(path, data) {
  const temporary = `${path}.${process.pid}.tmp`
  await rm(temporary, { force: true })
  await writeFile(temporary, data, { flag: 'wx' })
  await rename(temporary, path)
}

// SKILL.md goes last, after the marker: a failure in between leaves no SKILL.md (copied again next time), never an unmarked copy that would look like the install's own.
const SKILLS = [
  { name: 'assign-owner', from: 'integrations/assign-owner', extra: ['who-owns.mjs'] },
  { name: 'diagrams-skill', from: 'diagrams', extra: ['writing.md'] },
]

export async function installBundledSkills(root, { source = SOURCE, report = message => process.stderr.write(`${message}\n`) } = {}) {
  for (const { name, from, extra } of SKILLS) {
    const to = join(root, 'shared/tools', name)
    try {
      const state = !await exists(join(to, 'SKILL.md')) ? 'absent' : await exists(join(to, MARKER)) ? 'ours' : 'own'
      if (!machine.states[state].on?.CONFIGURE) continue
      await mkdir(to, { recursive: true })
      if ((await lstat(to)).isSymbolicLink()) throw Object.assign(new Error('symlink'), { code: 'ELOOP' })
      for (const file of extra) await place(join(to, file), await readFile(join(source, from, file)))
      await place(join(to, MARKER), '')
      await place(join(to, 'SKILL.md'), await readFile(join(source, from, 'SKILL.md')))
    } catch (error) { report(`BellTeam skills: ${name} を配置できませんでした（${error.code ?? error.message}）`) }
  }
}
