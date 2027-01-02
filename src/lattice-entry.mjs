import { createLatticeCore } from './lattice/core.mjs'
import { createLatticeCli } from './lattice/cli.mjs'
import { createCodeCharts } from './lattice/code-chart.mjs'
import { createDiagramGate } from './lattice/diagram-gate.mjs'
import { createDiagramSnapshots } from './lattice/diagram-snapshot.mjs'
import { createReadDiagrams } from './lattice/read-diagrams.mjs'
import { createLatticeDispatcher } from './lattice-dispatcher.mjs'
import { createLatticeChildChannel } from './lattice-ipc.mjs'
import { verifyLatticeLocks } from './lattice-locks.mjs'

try {
  if (process.argv.length !== 3 || process.argv[2] !== 'builtin' && !/^[a-f0-9]{64}$/u.test(process.argv[2]))
    throw new Error('LATTICE_ENTRY_INVALID')
  verifyLatticeLocks()
  const log = line => process.stderr.write(line + '\n')
  const diagramGate = createDiagramGate({ log })
  let snapshots
  const cli = createLatticeCli({ diagramEnv: id => ({ ...diagramGate.env(), ...snapshots.env(id) }) })
  const codeCharts = createCodeCharts({ cli, log })
  snapshots = createDiagramSnapshots({ cli, codeCharts, diagramGate, log })
  const readDiagrams = createReadDiagrams({ cli, codeCharts, diagramGate, log })
  const dispatcher = createLatticeDispatcher({ core: createLatticeCore({ cli, codeCharts, diagramGate, snapshots, readDiagrams, log }) })
  createLatticeChildChannel({ dispatcher })
} catch {
  process.stderr.write('LATTICE_START_FAILED\n')
  process.exitCode = 1
  if (process.connected) process.disconnect()
}
