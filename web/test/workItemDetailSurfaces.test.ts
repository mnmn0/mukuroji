import { describe, expect, test } from 'bun:test'
import {
  hasWorkItemDetailPanel,
  WORK_ITEM_DETAIL_SURFACE_CAPABILITIES,
  type WorkItemDetailSurface,
} from '@mukuroji/contracts'

describe('Work Item detail surface capabilities', () => {
  test('offers the shared panels on both the Project and Team screens', () => {
    for (const panel of WORK_ITEM_DETAIL_SURFACE_CAPABILITIES.team.panels) {
      expect(hasWorkItemDetailPanel('project', panel)).toBe(true)
    }
    expect(hasWorkItemDetailPanel('team', 'key-actions')).toBe(true)
    expect(hasWorkItemDetailPanel('team', 'external-links')).toBe(true)
    expect(hasWorkItemDetailPanel('team', 'web-links')).toBe(true)
    expect(hasWorkItemDetailPanel('team', 'actual-dates')).toBe(true)
  })

  test('offers the Project panels and actual date correction on the Team page too', () => {
    // Every Work Item opens on the Team page, Project ones included.
    const surfaces: readonly WorkItemDetailSurface[] = ['project', 'team']
    for (const surface of surfaces) {
      expect(hasWorkItemDetailPanel(surface, 'schedule-baseline')).toBe(true)
      expect(hasWorkItemDetailPanel(surface, 'customer-impact')).toBe(true)
      expect(WORK_ITEM_DETAIL_SURFACE_CAPABILITIES[surface].correctsActualDates).toBe(true)
    }
  })
})
