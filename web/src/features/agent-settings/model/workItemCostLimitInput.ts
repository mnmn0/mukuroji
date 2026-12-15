import { isWorkItemCostLimitMicroUsd } from '@mukuroji/contracts'

/** Micro USD in one US dollar. */
const MICRO_USD_PER_USD = 1_000_000

/** Result of reading a typed AI cost limit per Work Item. */
type WorkItemCostLimitInput =
  | {
      /** The value is blank or a valid amount. */
      valid: true
      /** Limit in micro USD; absent when the value is blank. */
      microUsd?: number
    }
  | {
      /** The value cannot be saved. */
      valid: false
    }

/**
 * Reads a typed AI cost limit per Work Item: a positive USD amount with at most two decimals, within
 * the limit the server accepts.
 *
 * @param text - Form value.
 * @returns The limit in micro USD, no limit for a blank value, or invalid.
 */
export function readWorkItemCostLimitInput(text: string): WorkItemCostLimitInput {
  const trimmed = text.trim()
  if (trimmed === '') return { valid: true }
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) return { valid: false }
  const microUsd = Math.round(Number(trimmed) * MICRO_USD_PER_USD)
  return isWorkItemCostLimitMicroUsd(microUsd) ? { valid: true, microUsd } : { valid: false }
}

/**
 * Formats a saved AI cost limit as the form value an operator edits.
 *
 * @param microUsd - Limit in micro USD.
 * @returns USD amount such as `12.5`.
 */
export function formatWorkItemCostLimitInput(microUsd: number): string {
  return String(microUsd / MICRO_USD_PER_USD)
}
