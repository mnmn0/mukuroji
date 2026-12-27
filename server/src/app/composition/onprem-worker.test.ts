import { expect, test } from 'bun:test'
import { WORK_ITEM_IMPORT_LEASE_SECONDS } from '../../modules/work-items/work-item-import'
import { WORK_ITEM_IMPORT_TIMEOUT_SECONDS, WORK_ITEM_IMPORT_VISIBILITY_SECONDS } from './onprem-worker'

test('the message of a dead worker comes back only after its import lease has run out, even when no extension succeeded', () => {
  // The handler may renew the lease until its time limit, which starts after the receive. With every
  // extension failed, the message comes back this long after the receive.
  const latestLeaseEndSeconds = WORK_ITEM_IMPORT_TIMEOUT_SECONDS + WORK_ITEM_IMPORT_LEASE_SECONDS
  // Room for the answer of the receive, the last step in flight when the limit passes, and clocks that differ.
  const marginSeconds = 60
  expect(WORK_ITEM_IMPORT_VISIBILITY_SECONDS).toBeGreaterThan(latestLeaseEndSeconds + marginSeconds)
})
