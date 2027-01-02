import { fileURLToPath } from 'node:url'

/** The guide that lies beside this command, wherever it is installed. */
export const GUIDE = fileURLToPath(new URL('../writing.md', import.meta.url))
export const NO_DIAGRAMS = `diagrams: there is no .c4 file under docs/architecture that Git tracks or would add. How to start: ${GUIDE}`
