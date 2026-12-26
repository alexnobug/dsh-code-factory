/**
 * progress.ts — cheap, deterministic no-progress detection.
 *
 * DSH factory writes happen only when the captain (or a member report) calls a
 * tool. A member that is thinking, looping, or waiting on a long command leaves
 * the durable state in the same shape; repeated dispatches observe the same
 * signature. After {@link PROGRESS_STALL_THRESHOLD} consecutive unchanged
 * samples `factory_status` reports "疑似停滞" so the captain can soft-pause
 * (`factory_halt mode=pause`) instead of blindly burning `maxRounds`.
 *
 * This is deliberately a *signal*, not an auto-halt: an approval wait, an
 * external slow test, or a human decision can all legitimately go quiet. The
 * status note leaves the decision with the captain/user.
 *
 * @module dsh-code-factory/store/progress
 */

import { createHash } from 'node:crypto'
import type { FactoryProgress, FactoryState } from '../shared/types.js'

/** Consecutive unchanged samples that make a running factory "suspected stalled". */
export const PROGRESS_STALL_THRESHOLD = 3

/**
 * Fingerprint only durable, progress-relevant shape. Timestamps and the ledger
 * are excluded: a repeated wait/dispatch must produce the same signature, while
 * a report, gate, stage transition, roster change or DoD result changes it.
 */
export function progressSignature(state: FactoryState): string {
  const basis = {
    phase: state.phase,
    stages: state.stages.map((stage) => [stage.id, stage.status, stage.round, stage.lastGate?.ok ?? null, stage.lastGate?.at ?? null]),
    members: state.members.map((member) => [member.role, member.status, member.currentStage ?? '', member.sessionId ?? '']),
    dod: state.dod.map((item) => [item.id, item.ok, item.status ?? null]),
  }
  return createHash('sha256').update(JSON.stringify(basis)).digest('hex')
}

/** Advance the progress sample once, after a state mutation has been applied. */
export function sampleFactoryProgress(state: FactoryState, now: number): FactoryProgress {
  const signature = progressSignature(state)
  const previous = state.progress
  if (previous !== undefined && previous.signature === signature) {
    return {
      signature,
      unchanged: previous.unchanged + 1,
      lastChangedAt: previous.lastChangedAt,
      checkedAt: now,
    }
  }
  return { signature, unchanged: 1, lastChangedAt: now, checkedAt: now }
}

/** True when the last samples show no durable shape change at all. */
export function progressIsStalled(progress: FactoryProgress | undefined): boolean {
  return progress !== undefined && progress.unchanged >= PROGRESS_STALL_THRESHOLD
}
