import { createProductionFileScanResultHandler } from '../app/composition/file-scan-results'
import { createLazySingleton } from '../app/composition/lazy-singleton'
import { createRuntimeControlGuardedHandler } from '../app/composition/runtime-control'

const getHandler = createLazySingleton(createProductionFileScanResultHandler)

/** Marks clean versions of completed uploads; it shares the automation schedule scope. */
export const handler = createRuntimeControlGuardedHandler(
  'automation-schedule',
  async () => getHandler()(),
)
