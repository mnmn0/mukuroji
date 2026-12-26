import { runOnpremWorker } from '../app/composition/onprem-worker'

// onprem worker entry (Bun). The handlers are imported only when the composition asks for them,
// after it has prepared the platform.
await runOnpremWorker(process.env, async () => {
  const [schedules, connectors, imports, webhooks, auditProjection, automationEvents] = await Promise.all([
    import('./scheduled-jobs-handler'),
    import('./connector-handler'),
    import('./work-item-import.handler'),
    import('./webhook-handler'),
    import('./audit-projection-handler'),
    import('./automation-event-handler'),
  ])
  return {
    scheduledJobs: (softwareFactoryDeployed) =>
      schedules.selectDeployedScheduledJobs(schedules.scheduledJobs, softwareFactoryDeployed),
    pollConnectors: () => connectors.pollHandler({}),
    importWorkItems: imports.workItemImportHandler,
    deliverWebhooks: webhooks.deliveryHandler,
    syncConnectors: connectors.queueHandler,
    projectAudit: auditProjection.handler,
    runAutomations: automationEvents.handler,
  }
})
process.exit(0)
