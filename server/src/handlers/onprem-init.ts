import { runOnpremInitialization } from '../app/composition/onprem-initialization'

// onprem initialization entry (Bun), run by the Helm hook Job before pods of a new revision start.
await runOnpremInitialization(process.env)
process.exit(0)
