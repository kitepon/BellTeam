// The real child without the start binary's locks.
import { createDiagramViewCore } from '../../src/diagram-view/core.mjs'
import { createDiagramViewDispatcher } from '../../src/diagram-view-dispatcher.mjs'
import { createDiagramViewChildChannel } from '../../src/diagram-view-ipc.mjs'

createDiagramViewChildChannel({ dispatcher: createDiagramViewDispatcher({ core: createDiagramViewCore() }) })
