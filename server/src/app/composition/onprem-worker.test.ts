import { expect, test } from 'bun:test'
import { WORK_ITEM_IMPORT_LEASE_SECONDS } from '../../modules/work-items/work-item-import'
import { WORK_ITEM_IMPORT_VISIBILITY_SECONDS } from './onprem-worker'

test('the message of a dead worker comes back only after its import lease has run out', () => {
  // The lease is renewed at every step, the visibility once a minute; SQS may take 10 seconds to answer.
  const longestSinceLastExtensionSeconds = 60 + 10
  expect(WORK_ITEM_IMPORT_VISIBILITY_SECONDS - longestSinceLastExtensionSeconds)
    .toBeGreaterThan(WORK_ITEM_IMPORT_LEASE_SECONDS)
})
