/**
 * engine/dod.ts — DoD projections.
 *
 * The definition-of-done projections every DoD-reading tool renders: one row
 * per checklist item, the item-state vocabulary, and the pass/fail summaries
 * shared by `factory_gate`, `factory_status`, `factory_dod_check` and
 * `factory_deliver`.
 *
 * Moved here verbatim from the former single-file `src/tools/engine.ts`
 * (engineering review finding M5). Only this header, the imports and the
 * `export` keywords on cross-module helpers are new — no body was edited.
 *
 * @module dsh-code-factory/tools/engine/dod
 */

import type { DodStatus } from '../../shared/types.js'
import { getDodItem } from '../../domain/dod.js'
import { dodStatusOf } from '../../domain/gates.js'

import type { DodItemRow, DodSummaryRow } from './plumbing.js'

/**
 * True when a persisted DoD item was skipped because the factory never took the
 * security path. `DodState` (the persisted shape) has no `skipped` flag, so the
 * reason is re-derived from the item definition instead of being invented.
 */
function dodItemSkipped(id: number, securityTriggered: boolean): boolean {
  return !securityTriggered && getDodItem(id)?.securityOnly === true
}
/**
 * Resolves one *persisted* DoD row to its verdict.
 *
 * Rows written before `status` existed carry only `ok`, so a non-applicable
 * audit is re-derived from the item definition (exactly as {@link dodItemSkipped}
 * does). Both shapes therefore roll up honestly without a migration.
 */
export function dodStateStatus(
  item: { readonly id: number; readonly ok: boolean; readonly status?: DodStatus },
  securityTriggered: boolean,
): DodStatus {
  return dodStatusOf({
    ok: item.ok,
    ...(item.status === undefined ? {} : { status: item.status }),
    skipped: dodItemSkipped(item.id, securityTriggered),
  })
}
/** Roll-up over the persisted DoD states. */
export function summarizeDodStates(
  items: readonly { readonly id: number; readonly ok: boolean; readonly status?: DodStatus }[],
  securityTriggered: boolean,
): DodSummaryRow {
  const verdicts = items.map((item) => dodStateStatus(item, securityTriggered))
  const count = (status: DodStatus) => verdicts.filter((verdict) => verdict === status).length
  const failed = count('failed')
  const pending = count('pending')
  return {
    passed: count('passed'),
    total: items.length,
    failed,
    pending,
    skipped: count('skipped'),
    ok: failed === 0 && pending === 0,
  }
}
/** Roll-up of one live DoD audit. */
export function summarizeDodAudit(summary: {
  readonly total: number
  readonly passed: number
  readonly failed: number
  readonly skipped: number
  readonly pending: number
  readonly ok: boolean
}): DodSummaryRow {
  return {
    passed: summary.passed,
    total: summary.total,
    failed: summary.failed,
    pending: summary.pending,
    skipped: summary.skipped,
    ok: summary.ok,
  }
}
/** Projection of one DoD audit's item rows. */
export function dodRows(
  results: readonly {
    readonly id: number
    readonly label: string
    readonly ok: boolean
    readonly status: DodStatus
    readonly skipped: boolean
    readonly evidence: string
    readonly needsExecution: boolean
  }[],
): DodItemRow[] {
  return results.map((item) => ({
    id: item.id,
    label: item.label,
    ok: item.ok,
    status: item.status,
    skipped: item.skipped,
    evidence: item.evidence,
    needsExecution: item.needsExecution,
  }))
}
/** Projection of the persisted DoD states. */
export function dodStateRows(
  items: readonly {
    readonly id: number
    readonly label: string
    readonly ok: boolean
    readonly status?: DodStatus
    readonly evidence?: string
  }[],
  securityTriggered: boolean,
): DodItemRow[] {
  return items.map((item) => {
    const status = dodStateStatus(item, securityTriggered)
    return {
      id: item.id,
      label: item.label,
      ok: item.ok,
      status,
      skipped: status === 'skipped',
      evidence: item.evidence ?? '',
      needsExecution: false,
    }
  })
}
