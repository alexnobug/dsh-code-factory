/**
 * Pure state logic for the factory store.
 *
 * Three responsibilities, all side-effect free:
 *  1. the legal-transition tables for tasks, stages, members and factory phases;
 *  2. `sanitizeKey()` — the single gate every on-disk path segment goes through;
 *  3. query helpers over `FactoryState` (`findStage`, `findMember`, …).
 *
 * Keeping this module free of `node:fs` means the store's rules can be reasoned
 * about (and unit-tested) without a filesystem. It does use `node:crypto` for key
 * digests — this whole directory is host-only, and the client tsconfig excludes
 * `src/store`.
 *
 * @module dsh-code-factory/store/state
 */

import { createHash } from 'node:crypto'

// `MEMBER_STATUSES` is re-exported below for every existing importer, but the
// local binding is what `summarizeMembers` counts against, so it is imported too.
import { MEMBER_STATUSES } from '../shared/types.js'
import type {
  FactoryPhase,
  FactoryState,
  MemberState,
  MemberStatus,
  StageStateRec,
  StageStatus,
} from '../shared/types.js'

/* ------------------------------------------------------------------ errors */

/** Base class for every error the store raises, carrying a stable `code`. */
export class FactoryError extends Error {
  /** Stable machine-readable discriminator, e.g. `'path'`, `'transition'`. */
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'FactoryError'
    this.code = code
  }
}

/** A path segment (factory id, mailbox key, artifact path) failed validation. */
export class FactoryPathError extends FactoryError {
  constructor(message: string) {
    super('path', message)
    this.name = 'FactoryPathError'
  }
}

/** The persisted state is missing required fields or is not valid JSON. */
export class FactoryStateError extends FactoryError {
  constructor(message: string) {
    super('state', message)
    this.name = 'FactoryStateError'
  }
}

/** A status change was requested that the transition table does not allow. */
export class FactoryTransitionError extends FactoryError {
  /** Transition family: `task` | `stage` | `member` | `phase`. */
  readonly kind: string
  readonly from: string
  readonly to: string

  constructor(kind: string, from: string, to: string) {
    super(
      'transition',
      `illegal ${kind} transition ${from} -> ${to}` +
        ` (allowed: ${(allowedFor(kind, from) ?? []).join(', ') || 'none — terminal state'})`,
    )
    this.name = 'FactoryTransitionError'
    this.kind = kind
    this.from = from
    this.to = to
  }
}

/* ---------------------------------------------------------------- key rules */

/** Default maximum length (in code points) of a sanitised key. */
export const DEFAULT_MAX_KEY_LENGTH = 64
/** Default length of the uniqueness digest appended on truncation/collapse. */
export const DEFAULT_KEY_DIGEST_LENGTH = 12
/** The only separator `sanitizeKey` ever emits. */
export const KEY_SEPARATOR = '-'
/** Hard ceiling on `maxLength`, so a key always fits one NTFS path component. */
const MAX_KEY_LENGTH_CEILING = 120

/** Unicode letters and digits — the only characters kept verbatim. */
const ALNUM = /[\p{L}\p{N}]/u
/** Windows device names that can never be a bare file/directory name. */
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
/** Characters that are illegal (or dangerous) inside one path segment. */
const UNSAFE_SEGMENT = /[\\/:*?"<>|\u0000-\u001f]/

/** Options for {@link sanitizeKey}. */
export interface SanitizeKeyOptions {
  /** Maximum length of the result in code points. Default {@link DEFAULT_MAX_KEY_LENGTH}. */
  readonly maxLength?: number
  /** Digest length used for the uniqueness suffix. Default {@link DEFAULT_KEY_DIGEST_LENGTH}. */
  readonly digestLength?: number
  /** Separator emitted when runs of unsafe characters are folded. Default `-`. */
  readonly separator?: string
  /** Prefix used when the input contains no letters/digits at all. Default `k`. */
  readonly fallbackPrefix?: string
}

/**
 * Turn an arbitrary human string into a safe, unique, single path segment.
 *
 * Rules (all deterministic):
 *  - Unicode letters and digits are kept verbatim; every other code point
 *    collapses into a single `-` (runs collapse, and no key starts or ends with
 *    the separator).
 *  - A name with no letters/digits at all (emoji-only, punctuation-only, empty)
 *    falls back to `<prefix>-<digest>`.
 *  - A name longer than `maxLength` is truncated to fit `maxLength` code points
 *    and gets a `-<digest>` suffix derived from the *full* input, so two names
 *    sharing a long prefix can never collide.
 *  - Windows device names (`CON`, `NUL`, `LPT1`, …) get the digest suffix too.
 *  - The input is NFC-normalised first, so canonically equivalent spellings map
 *    to the same key.
 *  - The result is idempotent: `sanitizeKey(sanitizeKey(x)) === sanitizeKey(x)`.
 *
 * The result never contains `/`, `\`, `.`, a drive letter, a control character,
 * a trailing space or a trailing dot, so it can be joined onto a base directory
 * without any traversal risk.
 */
export function sanitizeKey(name: string, options: SanitizeKeyOptions = {}): string {
  const requestedMax = Math.trunc(options.maxLength ?? DEFAULT_MAX_KEY_LENGTH)
  const maxLength = Math.min(Math.max(requestedMax, 8), MAX_KEY_LENGTH_CEILING)
  const digestLength = Math.min(Math.max(Math.trunc(options.digestLength ?? DEFAULT_KEY_DIGEST_LENGTH), 4), Math.max(4, maxLength - 4))
  const separator = options.separator && options.separator.length > 0 ? options.separator : KEY_SEPARATOR
  const fallbackPrefix = options.fallbackPrefix && options.fallbackPrefix.length > 0 ? options.fallbackPrefix : 'k'

  const input = (typeof name === 'string' ? name : name === null || name === undefined ? '' : String(name)).normalize('NFC')

  let folded = ''
  let separatorPending = false
  for (const char of input) {
    if (ALNUM.test(char)) {
      if (separatorPending && folded.length > 0) folded += separator
      separatorPending = false
      folded += char
    } else {
      separatorPending = true
    }
  }

  const digest = keyDigest(input, digestLength)

  if (folded.length === 0) return `${fallbackPrefix}${separator}${digest}`

  const codePoints = [...folded]
  if (codePoints.length > maxLength) {
    const budget = Math.max(1, maxLength - separator.length - digestLength)
    const head = trimTrailingSeparator(codePoints.slice(0, budget).join(''), separator)
    folded = head.length > 0 ? `${head}${separator}${digest}` : `${fallbackPrefix}${separator}${digest}`
  }

  if (WINDOWS_RESERVED.test(folded)) folded = `${folded}${separator}${digest}`

  return folded
}

/**
 * True when `key` is usable as one path segment: non-empty, no separators, no
 * traversal, no Windows-illegal characters, no trailing dot/space.
 */
export function isSafeKey(key: string): boolean {
  if (typeof key !== 'string') return false
  if (key.length === 0 || key.length > 255) return false
  if (key === '.' || key === '..') return false
  if (UNSAFE_SEGMENT.test(key)) return false
  if (/[. ]$/.test(key)) return false
  return true
}

/**
 * Canonical factory ids: 8 hex chars from `create()`, but any safe
 * `[A-Za-z0-9](-?[A-Za-z0-9])*` token up to 64 chars is accepted. Rejects `..`,
 * separators, drive letters and trailing separators — i.e. everything that could
 * change the meaning of a joined path.
 */
export function isSafeFactoryId(id: string): boolean {
  return typeof id === 'string' && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?$/.test(id)
}

function keyDigest(input: string, length: number): string {
  return createHash('sha256').update(input, 'utf8').digest('hex').slice(0, length)
}

function trimTrailingSeparator(value: string, separator: string): string {
  let out = value
  while (out.length > 0 && out.endsWith(separator)) out = out.slice(0, out.length - separator.length)
  return out
}

/* --------------------------------------------------------- transition tables */

/**
 * Task-board lifecycle, mirroring the shared task list this plugin drives.
 *
 * Terminal states are immutable: a retry is a *new attempt* and therefore goes
 * back through `pending` explicitly, never `failed -> completed`.
 */
export type FactoryTaskStatus = 'pending' | 'claimed' | 'in_progress' | 'completed' | 'failed' | 'cancelled'

/** Every task status, in lifecycle order. */
export const FACTORY_TASK_STATUSES: readonly FactoryTaskStatus[] = [
  'pending',
  'claimed',
  'in_progress',
  'completed',
  'failed',
  'cancelled',
]

/** Legal task transitions. `claimed` may never jump straight to `completed`. */
export const TASK_STATUS_TRANSITIONS: Readonly<Record<FactoryTaskStatus, readonly FactoryTaskStatus[]>> = {
  pending: ['claimed', 'cancelled'],
  claimed: ['in_progress', 'pending', 'failed', 'cancelled'],
  in_progress: ['completed', 'failed', 'cancelled'],
  completed: [],
  // Terminal for this attempt; a retry re-enters through `pending` with a new attempt id.
  failed: ['pending'],
  cancelled: [],
}

/**
 * Legal stage transitions inside one pipeline run.
 *
 * `passed -> active|pending` is intentional: when a downstream gate fails,
 * `failGoto` rewinds an already-passed stage so its roles redo the work, and the
 * engine bumps that stage's `round`. `rejected` is the gate-said-no state; the
 * engine then either retries in place (`rejected -> active`) or rewinds to
 * `failGoto` (`rejected -> pending`).
 */
export const STAGE_STATUS_TRANSITIONS: Readonly<Record<StageStatus, readonly StageStatus[]>> = {
  pending: ['active'],
  active: ['gate', 'rejected', 'pending'],
  gate: ['passed', 'rejected', 'active'],
  passed: ['active', 'pending', 'gate'],
  rejected: ['active', 'pending'],
}

/**
 * Legal member transitions. `removed` is terminal; `done` can be re-opened by a later gate.
 *
 * The edges out of `staged`, `done` and `error` are wider than the happy path on purpose:
 * a member's *own* report (`factory_report` / `factory_block`) is an independent input, so it
 * can arrive before the scheduler has observed the member start (source `staged`), after an
 * earlier stage already closed it (source `done`), or after a spawn failure was recorded
 * (source `error`). Narrowing these would turn an ordinary timing difference into a crash.
 */
export const MEMBER_STATUS_TRANSITIONS: Readonly<Record<MemberStatus, readonly MemberStatus[]>> = {
  staged: ['idle', 'working', 'blocked', 'done', 'error', 'removed'],
  idle: ['working', 'rework', 'blocked', 'done', 'error', 'removed'],
  working: ['idle', 'rework', 'blocked', 'done', 'error', 'removed'],
  rework: ['working', 'idle', 'blocked', 'done', 'error', 'removed'],
  blocked: ['idle', 'working', 'rework', 'done', 'error', 'removed'],
  done: ['working', 'rework', 'idle', 'blocked', 'error', 'removed'],
  error: ['idle', 'working', 'staged', 'blocked', 'done', 'removed'],
  removed: [],
}

/** Legal factory-phase transitions. `delivered` and `discarded` are terminal. */
export const FACTORY_PHASE_TRANSITIONS: Readonly<Record<FactoryPhase, readonly FactoryPhase[]>> = {
  staged: ['running', 'discarded'],
  running: ['halted', 'delivered', 'discarded', 'staged'],
  halted: ['running', 'delivered', 'discarded'],
  delivered: [],
  discarded: [],
}

/**
 * Every member status, in lifecycle order.
 *
 * Re-exported from `src/shared/types.ts` (review finding H8): the browser half
 * parses the wire payload against the same list, and `shared` is the only layer
 * both halves may import. Declaring it here again would let the two drift, and a
 * drift is silent — the parser substitutes its fallback instead of reporting.
 */
export { FACTORY_PHASES, MEMBER_STATUSES, STAGE_STATUSES } from '../shared/types.js'

/** True when the task status is terminal for the current attempt. */
export function isTerminalTaskStatus(status: FactoryTaskStatus): boolean {
  return TASK_STATUS_TRANSITIONS[status].length === 0
}

/** True when the factory phase cannot change any more. */
export function isTerminalPhase(phase: FactoryPhase): boolean {
  return FACTORY_PHASE_TRANSITIONS[phase].length === 0
}

/** Predicate for {@link TASK_STATUS_TRANSITIONS}. */
export function canTransitionTask(from: FactoryTaskStatus, to: FactoryTaskStatus): boolean {
  return TASK_STATUS_TRANSITIONS[from]?.includes(to) ?? false
}

/** Predicate for {@link STAGE_STATUS_TRANSITIONS}. */
export function canTransitionStage(from: StageStatus, to: StageStatus): boolean {
  return STAGE_STATUS_TRANSITIONS[from]?.includes(to) ?? false
}

/** Predicate for {@link MEMBER_STATUS_TRANSITIONS}. */
export function canTransitionMember(from: MemberStatus, to: MemberStatus): boolean {
  return MEMBER_STATUS_TRANSITIONS[from]?.includes(to) ?? false
}

/** Predicate for {@link FACTORY_PHASE_TRANSITIONS}. */
export function canTransitionPhase(from: FactoryPhase, to: FactoryPhase): boolean {
  return FACTORY_PHASE_TRANSITIONS[from]?.includes(to) ?? false
}

/** Throw a {@link FactoryTransitionError} unless the transition is legal. */
export function assertTransition(kind: 'task' | 'stage' | 'member' | 'phase', from: string, to: string): void {
  const allowed = allowedFor(kind, from)
  if (allowed !== undefined && allowed.includes(to)) return
  throw new FactoryTransitionError(kind, from, to)
}

function allowedFor(kind: string, from: string): readonly string[] | undefined {
  switch (kind) {
    case 'task':
      return TASK_STATUS_TRANSITIONS[from as FactoryTaskStatus]
    case 'stage':
      return STAGE_STATUS_TRANSITIONS[from as StageStatus]
    case 'member':
      return MEMBER_STATUS_TRANSITIONS[from as MemberStatus]
    case 'phase':
      return FACTORY_PHASE_TRANSITIONS[from as FactoryPhase]
    default:
      return undefined
  }
}

/* --------------------------------------------------------------- mutators */

/**
 * Apply a legal stage status change in place and keep its timestamps coherent.
 *
 * @throws FactoryTransitionError when the change is not in {@link STAGE_STATUS_TRANSITIONS}.
 */
export function transitionStage(rec: StageStateRec, to: StageStatus, at: number = Date.now()): StageStateRec {
  // Landing on the state you are already in is a NO-OP, not an illegal move.
  // This matters because the callers are retry paths: `rollbackFor` rewinds a
  // whole range of stages and may meet one that a previous round already
  // rewound, and a re-dispatch may re-assert `active` on an active stage.
  // Without this short-circuit the guards would turn today's harmless re-write
  // into a thrown error - the transition *table* is about real changes.
  if (rec.status === to) return rec
  assertTransition('stage', rec.status, to)
  rec.status = to
  switch (to) {
    case 'active':
      // Re-entering `active` (inline retry or failGoto rewind) starts a new run.
      rec.startedAt = at
      rec.endedAt = undefined
      break
    case 'passed':
    case 'rejected':
      rec.startedAt = rec.startedAt ?? at
      rec.endedAt = at
      break
    case 'pending':
      rec.startedAt = undefined
      rec.endedAt = undefined
      break
    case 'gate':
    default:
      break
  }
  return rec
}

/**
 * Apply a legal member status change in place and keep its timestamps coherent.
 *
 * @throws FactoryTransitionError when the change is not in {@link MEMBER_STATUS_TRANSITIONS}.
 */
export function transitionMember(member: MemberState, to: MemberStatus, at: number = Date.now()): MemberState {
  // See {@link transitionStage}: re-asserting the current status is a no-op.
  // `MEMBER_STATUS_TRANSITIONS` has no self-edge (`working -> working` is not
  // listed), yet the scheduler legitimately re-wakes an already-working member
  // and the engine re-derives `idle` for a member that is already idle.
  if (member.status === to) return member
  assertTransition('member', member.status, to)
  member.status = to
  switch (to) {
    case 'working':
    case 'rework':
      member.startedAt = member.startedAt ?? at
      member.endedAt = undefined
      break
    case 'done':
    case 'error':
    case 'removed':
      member.startedAt = member.startedAt ?? at
      member.endedAt = at
      break
    default:
      member.endedAt = undefined
      break
  }
  return member
}

/** Count one dispatch attempt on a stage. */
export function countStageAttempt(rec: StageStateRec): StageStateRec {
  rec.attempts += 1
  return rec
}

/**
 * Apply a legal phase change in place and touch the factory's `updatedAt`.
 *
 * The phase is the one field whose transitions the cockpit colours and the
 * resume path both read, and `delivered` / `discarded` are terminal — so a
 * typo'd phase is not a cosmetic bug, it is an unrecoverable factory. Routing
 * every write through here is what makes {@link FACTORY_PHASE_TRANSITIONS}
 * load-bearing instead of decorative.
 *
 * @throws FactoryTransitionError when the change is not in {@link FACTORY_PHASE_TRANSITIONS}.
 */
export function transitionPhase(state: FactoryState, to: FactoryPhase, at: number = Date.now()): FactoryState {
  // See {@link transitionStage}: re-asserting the current phase is a no-op.
  if (state.phase === to) return state
  assertTransition('phase', state.phase, to)
  state.phase = to
  state.updatedAt = at
  return state
}

/* ---------------------------------------------------------------- queries */

/** The stage record with this id, or `undefined`. */
export function findStage(state: FactoryState, stageId: string): StageStateRec | undefined {
  return state.stages.find((stage) => stage.id === stageId)
}

/** Like {@link findStage} but throws when the pipeline template and the state disagree. */
export function requireStage(state: FactoryState, stageId: string): StageStateRec {
  const stage = findStage(state, stageId)
  if (!stage) throw new FactoryStateError(`factory ${state.id} has no stage "${stageId}"`)
  return stage
}

/** The stage's index in pipeline order, or `-1`. */
export function findStageIndex(state: FactoryState, stageId: string): number {
  return state.stages.findIndex((stage) => stage.id === stageId)
}

/** The member record for this role, or `undefined`. */
export function findMember(state: FactoryState, role: string): MemberState | undefined {
  return state.members.find((member) => member.role === role)
}

/** Like {@link findMember} but throws when the roster and the state disagree. */
export function requireMember(state: FactoryState, role: string): MemberState {
  const member = findMember(state, role)
  if (!member) throw new FactoryStateError(`factory ${state.id} has no member "${role}"`)
  return member
}

/** The member's index in roster order, or `-1`. */
export function findMemberIndex(state: FactoryState, role: string): number {
  return state.members.findIndex((member) => member.role === role)
}

/** The stage currently being worked (or awaiting its gate), if any. */
export function activeStage(state: FactoryState): StageStateRec | undefined {
  return state.stages.find((stage) => stage.status === 'active' || stage.status === 'gate')
}

/** Every stage that has not passed yet, in pipeline order. */
export function pendingStages(state: FactoryState): StageStateRec[] {
  return state.stages.filter((stage) => stage.status !== 'passed')
}

/** The declared stage that follows `stageId` in the pipeline, or `undefined` at the end. */
export function nextStageAfter(state: FactoryState, stageId: string): StageStateRec | undefined {
  const index = findStageIndex(state, stageId)
  if (index < 0) return undefined
  return state.stages[index + 1]
}

/** Members whose `currentStage` is this stage. */
export function membersOnStage(state: FactoryState, stageId: string): MemberState[] {
  return state.members.filter((member) => member.currentStage === stageId)
}

/** How many members sit in each status. Handy for the cockpit roster header. */
export function memberStatusCounts(state: FactoryState): Record<MemberStatus, number> {
  const counts = Object.fromEntries(MEMBER_STATUSES.map((status) => [status, 0])) as Record<MemberStatus, number>
  for (const member of state.members) {
    if (counts[member.status] === undefined) counts[member.status] = 0
    counts[member.status] += 1
  }
  return counts
}

/** `{ passed, total }` stage progress for one factory. */
export function stageProgress(state: FactoryState): { passed: number; total: number } {
  return {
    passed: state.stages.filter((stage) => stage.status === 'passed').length,
    total: state.stages.length,
  }
}

/** Sum of the tokens every member of this factory has burned. */
export function totalTokens(state: FactoryState): number {
  return state.members.reduce((sum, member) => sum + (Number.isFinite(member.tokens) ? member.tokens : 0), 0)
}
