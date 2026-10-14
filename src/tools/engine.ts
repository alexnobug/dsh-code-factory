/**
 * engine.ts — the **factory orchestration engine** behind the 15 tools.
 *
 * Every exported function here is one operation of the captain protocol, and the
 * tool definitions in `captain.ts` / `member.ts` are thin adapters over it
 * (parameters, output schema, render). Keeping the logic out of the tool bodies
 * means it can be driven and asserted without a tool registry — which is exactly
 * how the offline harness exercises `plan → approve → dispatch → gate → DoD →
 * deliver → delete`.
 *
 * ## Status authority
 *
 * `factory.json` is the truth source; the mailbox is the durable notification
 * channel and the cockpit's feed. Every operation follows the same shape:
 *
 *   1. resolve the call context (caller, workspace, store) — `context.ts`;
 *   2. mutate the record inside ONE `store.withLock(id, …)` window, which orders
 *      this process and holds the on-disk lock, so a second host cannot interleave,
 *      performing the subagent side effects (spawn / wake / interrupt / drain)
 *      while the lock is held, so a concurrent call cannot double-dispatch;
 *   3. only then write the mailbox copies and register the artifacts — neither of
 *      which is allowed to fail the operation.
 *
 * **No session events are written.** An out-of-repo plugin cannot append a custom
 * session-event type (the persistence read path rejects a log whose types are
 * unknown to the harness, and `Session.append` cannot set the `ignorable` marker),
 * so writing `code-factory/*` made every session that used this plugin
 * unreadable. The harness records first-party `tool/call` + `tool/result` for each
 * `factory_*` invocation by itself; see `context.ts`.
 *
 * ## The staged two-phase protocol
 *
 * {@link planFactory} only writes a staged plan: **no child session is created**.
 * {@link approveFactory} is the single place that moves a factory to `running`
 * and dispatches the first stage. Re-approving an already-running factory is a
 * no-op that reports the same phase (idempotent), because the scheduler's own
 * anti-duplicate rules are what keep the members unique.
 *
 * ## Gate authority
 *
 * {@link gateFactory} never invents a verdict: it hands the stage's template gate
 * to `runtime/gates-runner`, which refuses any command that is not in the
 * pipeline's own command vocabulary, and takes the domain's verdict back. A
 * failure rolls the pipeline back to `failGoto`, increments the round, writes the
 * corrective list into the responsible roles' mailboxes and (when the member has
 * a session) wakes it with a rework turn. Rounds are per stage and
 * `round >= maxRounds` escalates to the human instead of reworking — the same
 * condition `runtime/scheduler` uses when it refuses to plan a rework.
 *
 * @module dsh-code-factory/tools/engine
 */

import { randomUUID } from 'node:crypto'

import type {
  ArtifactRecord,
  DodStatus,
  FactoryMessage,
  FactoryPhase,
  FactoryState,
  GateAction,
  MemberState,
  MessageKind,
  PipelineId,
  StageDef,
  StageStateRec,
} from '../shared/types.js'
import { MESSAGE_KINDS } from '../shared/types.js'
import { getDodItem } from '../domain/dod.js'
import { dodStatusOf } from '../domain/gates.js'
import { getPipeline, getStage, isFinalStage, resolveStageRoles, stageIds, stageIndex } from '../domain/pipeline.js'
import {
  DEFAULT_DEV_ROLE,
  assembleTeam,
  normaliseRoster,
  requiredRolesFor,
  sanitizeCap,
  securitySignal,
  teamFloor,
  trimToCap,
} from '../domain/router.js'
import {
  EXTRA_ROLES,
  ROLE_IDS,
  SECURITY_ROLE_ID,
  TRIAD_BASE_ROLES,
  canonicalRoleId,
  getRole,
  isDevRoleId,
  isRoleId,
  roleTitle,
} from '../domain/roles.js'
import { TASK_TYPE_IDS, getTaskType } from '../domain/task-types.js'
import type { MemberDispatchFocus } from '../prompt/member-brief.js'
import { renderStageDispatch } from '../prompt/member-brief.js'
import { createGateRunner, type GateRunner } from '../runtime/gates-runner.js'
import { dispatchToMember, findMember, interruptMember, drainMembers, sendToMember } from '../runtime/members.js'
import {
  applyStageDispatch,
  memberExecutorVerdict,
  planStageDispatch,
  reconcileStrandedMembers,
  schedulerProbes,
  selectDispatchStage,
  type DispatchAttempt,
  type SchedulerInputs,
  type StageDispatchOutcome,
  type StageDispatchPlan,
} from '../runtime/scheduler.js'
import { activeStage, pendingStages, transitionMember, transitionPhase, transitionStage } from '../store/state.js'
import { mailboxStatus } from '../store/store.js'
import {
  FactoryToolError,
  jsonText,
  loadFactory,
  logLine,
  mutateFactory,
  requireCaptainOf,
  requireFactoryId,
  type ToolCallContext,
} from './context.js'

/* ------------------------------------------------------------------ limits */

/** Mailbox copies are clipped so one long dispatch cannot bloat the feed. */
const MAIL_CLIP_CHARS = 8_000

/** Largest number of upstream artifacts rendered into one dispatch. */
const UPSTREAM_ARTIFACT_LIMIT = 12

/** Per-factory attempt-ledger bound (the ledger is a process-local accelerator). */
const LEDGER_LIMIT = 400

/**
 * Narrows a model-supplied string to the closed `MessageKind` union.
 *
 * The list itself lives in `src/shared/types.ts` beside the union (review finding
 * H8 follow-up): the browser half validates the same field while parsing the
 * snapshot, and two hand-kept copies would let one side accept a kind the other
 * rejects, with no build error either way.
 */
function isMessageKind(value: string): value is MessageKind {
  return MESSAGE_KINDS.some((kind) => kind === value)
}

/* ------------------------------------------------------------- row shapes */

/** One roster row of a staged plan. */
export interface PlanRoleRow {
  readonly role: string
  readonly title: string
  readonly codename: string
  readonly tier: string
  readonly duties: string
}

/** One pipeline row of a staged plan. */
export interface PlanStageRow {
  readonly id: string
  readonly name: string
  readonly roles: string[]
  readonly parallel: boolean
  readonly humanApproval: boolean
  readonly gateType: string
  readonly maxRounds: number
  readonly failGoto?: string
}

/** One stage row of a live status projection. */
export interface StatusStageRow {
  readonly id: string
  readonly name: string
  readonly status: string
  readonly round: number
  readonly attempts: number
  readonly roles: string[]
  readonly parallel: boolean
  readonly humanApproval: boolean
  readonly gateType: string
  readonly failGoto?: string
  readonly lastGateOk?: boolean
  readonly lastGateDetail?: string
}

/** One member row of a live status projection. */
export interface StatusMemberRow {
  readonly role: string
  readonly title: string
  readonly codename: string
  readonly tier: string
  readonly duties: string
  readonly status: string
  readonly tokens: number
  readonly stage?: string
  readonly sessionId?: string
  readonly spawnError?: string
  readonly provider?: string
  readonly model?: string
}

/** One decision/dispatch row shared by approve and dispatch. */
export interface DispatchRow {
  readonly role: string
  readonly title: string
  readonly action: string
  readonly reason: string
  readonly ok: boolean
  readonly sessionId?: string
  readonly messageId?: string
  readonly mode?: string
  readonly error?: string
}

/** One executed command, as reported by the gate runner. */
export interface CommandRow {
  readonly command: string
  readonly ok: boolean
  readonly detail: string
  readonly exitCode?: number
  readonly timedOut: boolean
  readonly via: string
}

/** One DoD item row. */
export interface DodItemRow {
  readonly id: number
  readonly label: string
  readonly ok: boolean
  /** Verdict of this item; `ok` alone cannot tell `skipped` from `passed`. */
  readonly status: DodStatus
  readonly skipped: boolean
  readonly evidence: string
  readonly needsExecution: boolean
}

/** Roll-up of one DoD audit. */
export interface DodSummaryRow {
  readonly passed: number
  readonly total: number
  readonly failed: number
  readonly pending: number
  readonly skipped: number
  readonly ok: boolean
}

/* ---------------------------------------------------------------- helpers */

/** Trims a model-supplied optional string; blank means absent. */
function optional(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/** Trims a required string or refuses the call. */
function required(value: unknown, what: string): string {
  const trimmed = optional(value)
  if (trimmed === undefined) throw new FactoryToolError(`code-factory: ${what} 不能为空。`)
  return trimmed
}

/** Truncates a string for a mailbox line / a tool result. */
function clip(text: string, max = MAIL_CLIP_CHARS): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n…（截断，共 ${text.length} 字符）`
}

/** A finite non-negative integer, or `undefined`. */
function optionalCount(value: unknown, minimum = 0): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.max(minimum, Math.trunc(value))
}

/** One roster row for a role id. */
function roleRow(role: string): PlanRoleRow {
  const canonical = canonicalRoleId(role)
  const def = getRole(canonical)
  return {
    role: canonical,
    title: def?.title ?? canonical,
    codename: def?.codename ?? canonical.toUpperCase(),
    tier: def?.tier ?? 'chat',
    duties: def?.duties ?? '',
  }
}

/** One plan row for a stage definition of a pipeline template. */
function stageRow(def: StageDef): PlanStageRow {
  const row: PlanStageRow = {
    id: def.id,
    name: def.name,
    roles: [...def.roles],
    parallel: def.parallel === true,
    humanApproval: def.humanApproval === true,
    gateType: def.gate.type,
    maxRounds: def.maxRounds,
  }
  return def.failGoto === undefined ? row : { ...row, failGoto: def.failGoto }
}

/** All plan rows of one template. */
function pipelineRows(pipeline: PipelineId): PlanStageRow[] {
  return getPipeline(pipeline).map(stageRow)
}

/** One live member row. */
function memberRow(member: MemberState): StatusMemberRow {
  const role = roleRow(member.role)
  return {
    role: role.role,
    title: role.title,
    codename: role.codename,
    tier: role.tier,
    duties: role.duties,
    status: member.status,
    tokens: Number.isFinite(member.tokens) ? member.tokens : 0,
    ...(member.currentStage === undefined ? {} : { stage: member.currentStage }),
    ...(member.sessionId === undefined ? {} : { sessionId: member.sessionId }),
    ...(member.spawnError === undefined ? {} : { spawnError: member.spawnError }),
    ...(member.provider === undefined ? {} : { provider: member.provider }),
    ...(member.model === undefined ? {} : { model: member.model }),
  }
}

/** One live stage row. */
function statusStageRow(state: FactoryState, rec: StageStateRec): StatusStageRow {
  const def = getStage(state.pipeline, rec.id)
  const row: StatusStageRow = {
    id: rec.id,
    name: def?.name ?? rec.id,
    status: rec.status,
    round: rec.round,
    attempts: rec.attempts,
    roles: def === undefined ? [] : [...def.roles],
    parallel: def?.parallel === true,
    humanApproval: def?.humanApproval === true,
    gateType: def?.gate.type ?? rec.lastGate?.type ?? 'checklist',
    ...(rec.lastGate === undefined ? {} : { lastGateOk: rec.lastGate.ok, lastGateDetail: rec.lastGate.detail }),
    ...(def?.failGoto === undefined ? {} : { failGoto: def.failGoto }),
  }
  return row
}

/** New pipeline stage records for a factory being (re)staged. */
function freshStageRecords(pipeline: PipelineId): StageStateRec[] {
  return stageIds(pipeline).map((id) => ({ id, status: 'pending', round: 0, attempts: 0 }))
}

/** New member records for a roster that has not been spawned yet. */
function freshMemberRecords(team: readonly string[]): MemberState[] {
  return team.map((role) => ({ role, status: 'staged', tokens: 0 }))
}

/** True when `id` names a stage of this factory's own pipeline. */
function hasStage(state: FactoryState, id: string): boolean {
  return state.stages.some((rec) => rec.id === id)
}

/** The stage ids of this factory, for error text. */
function stageIdList(state: FactoryState): string {
  return state.stages.map((rec) => rec.id).join(' / ')
}

/**
 * Resolves a stage **the caller named itself** (a tool argument).
 *
 * An unknown value is an error, not a fallback: `member.currentStage` and
 * `artifacts.json` both record this string, so accepting a typo invents a
 * phantom stage that no gate ever reads while the member's real stage silently
 * stays active. The message lists the ids that would have been accepted.
 */
function resolveReportedStage(state: FactoryState, requested: string): string {
  const trimmed = requested.trim()
  if (!hasStage(state, trimmed)) {
    throw new FactoryToolError(
      `code-factory: 阶段 ${JSON.stringify(trimmed)} 不在工厂 ${state.id} 的流水线里。`
      + `本工厂的阶段是：${stageIdList(state)}。`
      + '请用其中之一，或省略 stage 让系统按你当前所在阶段归属。',
    )
  }
  return trimmed
}

/**
 * The stage a member's artifact belongs to when neither the member nor its roster
 * row names one: the stage it is working, else the first stage that has not passed.
 *
 * `preferred` here is a **derived hint** (the member's own `currentStage`), not a
 * tool argument, so it is only used when it names a real stage of this pipeline —
 * a stale value left by a re-planned factory must not throw, or that record could
 * never report again. Caller-supplied values go through {@link resolveReportedStage}.
 */
function artifactStageId(state: FactoryState, preferred?: string): string {
  const hint = preferred?.trim() ?? ''
  if (hint !== '' && hasStage(state, hint)) return hint
  const active = activeStage(state)
  if (active !== undefined) return active.id
  const next = pendingStages(state)[0]
  if (next !== undefined) return next.id
  return state.stages[state.stages.length - 1]?.id ?? state.pipeline
}

/** `<stateDir>/<id>/factory.json`, as the human sees it. */
function planPath(call: ToolCallContext, factoryId: string): string {
  return `${call.config.stateDir}/${factoryId}/factory.json`
}

/* ----------------------------------------------------------- attempt ledger */

/**
 * The dispatch ledger, **carried by the durable record** (`state.dispatchAttempts`).
 *
 * It used to be a process-local `Map` keyed by store root + factory id, on the
 * theory that it was only an accelerator. It was not: after a host restart the
 * ledger was empty, so `planStageDispatch` saw `member.status === 'working'` with
 * an executor it could not judge (`isLive` undefined) and answered `wait` until
 * the 30-minute stale threshold elapsed — a factory could sit still for half an
 * hour with nothing actually running (review finding M13).
 *
 * Storing it in `factory.json` costs one array rewrite per state save (capped by
 * `LEDGER_LIMIT`) and buys three things:
 *  - the recovery decision is available **immediately** after a cold start, from
 *    the same read that produced the state;
 *  - the ledger is covered by the same atomic write, the same cross-process lock
 *    and the same backup/restore drill as everything else in the record;
 *  - there is exactly one source of truth, so a stale in-memory copy cannot
 *    contradict what is on disk.
 */

/** The attempt list the scheduler should plan against. Never `undefined`. */
export function ledgerFor(state: FactoryState): readonly DispatchAttempt[] {
  return state.dispatchAttempts ?? []
}

/** Records one applied dispatch so the scheduler will not repeat it. */
function recordAttempt(
  state: FactoryState,
  attempt: Omit<DispatchAttempt, 'dispatchedAt'> & { readonly dispatchedAt?: number },
  now: number,
): void {
  const ledger = state.dispatchAttempts ?? (state.dispatchAttempts = [])
  ledger.push({ ...attempt, dispatchedAt: attempt.dispatchedAt ?? now })
  // Oldest first: the scheduler only ever looks at the newest entry per
  // (stage, role), so trimming from the front cannot change a decision, and it
  // bounds the rewrite cost of every subsequent save.
  if (ledger.length > LEDGER_LIMIT) ledger.splice(0, ledger.length - LEDGER_LIMIT)
}

/** Marks the attempts of one role (optionally one stage) as settled by a report. */
function settleAttempts(state: FactoryState, role: string, stageId: string | undefined, now: number): number {
  const ledger = state.dispatchAttempts
  if (ledger === undefined) return 0
  let settled = 0
  for (let index = ledger.length - 1; index >= 0; index -= 1) {
    const attempt = ledger[index]
    if (attempt === undefined || attempt.settledAt !== undefined) continue
    if (canonicalRoleId(attempt.role) !== canonicalRoleId(role)) continue
    if (stageId !== undefined && attempt.stageId !== stageId) continue
    ledger[index] = { ...attempt, settledAt: now }
    settled += 1
  }
  return settled
}

/**
 * Parks a stage at its gate once its owner has reported `done`.
 *
 * `gate` is the state the whole design assumes between "the member finished" and
 * "the captain adjudicated": `scheduler.selectDispatchStage` refuses to re-dispatch
 * a stage that is parked, `scheduler`'s `awaitingVerdict` and the "阶段等待裁决"
 * alert both key off `status === 'gate'`, and `STAGE_STATUS_TRANSITIONS` allows
 * `active -> gate`. Until this ran, the only writer was the humanApproval branch of
 * `gateFactory`, so every ordinary stage went `active -> passed` and those three
 * readers were unreachable.
 *
 * Only `active` is moved: `pending` has no work to adjudicate yet and the state
 * machine forbids `pending -> gate`, while `passed`/`rejected` are already decided
 * verdicts that a late report must not reopen. A second `done` report is a no-op.
 */
function parkStageAtGate(state: FactoryState, stageId: string, now: number): void {
  const rec = state.stages.find((stage) => stage.id === stageId)
  if (rec === undefined || rec.status !== 'active') return
  transitionStage(rec, 'gate', now)
}

/** Records every dispatch one applied plan actually delivered. */
function recordPlanAttempts(
  state: FactoryState,
  plan: StageDispatchPlan,
  outcome: StageDispatchOutcome,
  now: number,
): void {
  for (const decision of plan.dispatches) {
    if (!decision.consumesAttempt) continue
    const applied = outcome.applied.find((item) => canonicalRoleId(item.role) === canonicalRoleId(decision.role))
    // A failed dispatch never reached the member, so it is NOT an attempt: the
    // next dispatch must be free to retry it.
    if (applied === undefined) continue
    recordAttempt(
      state,
      {
        stageId: decision.stageId,
        round: plan.round,
        role: canonicalRoleId(decision.role),
        kind: decision.action === 'rework' ? 'rework' : 'initial',
        ...(applied.sessionId === undefined ? {} : { sessionId: applied.sessionId }),
      },
      now,
    )
  }
}

/* ------------------------------------------------------------- mail helpers */

/** Writes one mailbox line, clip-protected. */
async function postMail(
  call: ToolCallContext,
  factoryId: string,
  input: {
    readonly id: string
    readonly from: string
    readonly to: string
    readonly content: string
    readonly kind: MessageKind
    readonly stage?: string
    readonly round?: number
    readonly deliveredAt?: number
  },
): Promise<FactoryMessage> {
  return await call.store.mail(factoryId, {
    id: input.id,
    from: input.from,
    to: input.to,
    content: clip(input.content),
    kind: input.kind,
    ...(input.stage === undefined ? {} : { stage: input.stage }),
    ...(input.round === undefined ? {} : { round: input.round }),
    ...(input.deliveredAt === undefined ? {} : { deliveredAt: input.deliveredAt }),
  })
}

/** One captain log line in the feed (the captain's own inbox is the audit trail). */
async function captainNote(
  call: ToolCallContext,
  factoryId: string,
  content: string,
  kind: MessageKind = 'system',
  extra: { readonly stage?: string; readonly round?: number } = {},
): Promise<FactoryMessage> {
  return await postMail(call, factoryId, {
    id: randomUUID(),
    from: 'captain',
    to: 'captain',
    content,
    kind,
    ...(extra.stage === undefined ? {} : { stage: extra.stage }),
    ...(extra.round === undefined ? {} : { round: extra.round }),
  })
}

/* -------------------------------------------------------------- gate runner */

/** The gate executor for this call: real commands, real exit codes, template-only. */
function gateRunnerFor(call: ToolCallContext, allowNodeFallback: boolean): GateRunner {
  return createGateRunner({
    ctx: call.plugin,
    workspace: call.workspace,
    allowNodeFallback,
    onCommand: (outcome) => {
      logLine(call.plugin, outcome.ok ? 'info' : 'warn', `命令 ${outcome.command} → ${outcome.detail}`)
    },
  })
}

/** Projection of the commands one gate/DoD run started. */
function commandRows(
  outcomes: readonly {
    readonly command: string
    readonly ok: boolean
    readonly detail: string
    readonly exitCode: number | null
    readonly timedOut: boolean
    readonly via: string
  }[],
): CommandRow[] {
  return outcomes.map((outcome) => ({
    command: outcome.command,
    ok: outcome.ok,
    detail: outcome.detail,
    timedOut: outcome.timedOut,
    via: outcome.via,
    ...(outcome.exitCode === null ? {} : { exitCode: outcome.exitCode }),
  }))
}

/* ------------------------------------------------------------- roster rules */

/** Why the roster looks the way it does. */
interface RosterDecision {
  readonly taskType: string
  readonly pipeline: PipelineId
  readonly team: string[]
  readonly securityTriggered: boolean
  readonly trimmed: string[]
  /** Template-required roles the cap forced out; see {@link PlanFactoryResult.trimmedRequired}. */
  readonly trimmedRequired: string[]
  readonly overCap: boolean
  readonly reasons: string[]
}

/** Explicit roster input, validated against the role registry. */
function requireKnownRoles(roles: readonly string[]): string[] {
  const canonical: string[] = []
  const unknown: string[] = []
  for (const role of roles) {
    const id = canonicalRoleId(required(role, 'members[] 里的角色 id'))
    if (!isRoleId(id) || id === 'router') {
      unknown.push(String(role))
      continue
    }
    if (!canonical.includes(id)) canonical.push(id)
  }
  if (unknown.length > 0) {
    const extra = EXTRA_ROLES.map((def) => def.id).join('、')
    throw new FactoryToolError(
      `code-factory: 未注册的角色 ${unknown.join('、')}。可用角色: ${ROLE_IDS.filter((id) => id !== 'router').join('、')}`
        + `（按需附加岗位: ${extra}）；别名（如 sec_eng / fe_dev）会被规范化。`,
    )
  }
  return canonical
}

/**
 * Applies the product's roster invariants to any seed list: the iron triangle
 * (`pm` + `qa` + at least one `*_dev`), the security pin when the brief triggers
 * it, and the roster cap — all through the domain's own exported rules, so the
 * router and this function cannot drift apart.
 */
function shapeRoster(
  seed: readonly string[],
  securityTriggered: boolean,
  cap: number,
  required: readonly string[] = [],
): {
  readonly team: string[]
  readonly trimmed: string[]
  readonly trimmedRequired: string[]
  readonly overCap: boolean
  readonly notes: string[]
} {
  const notes: string[] = []
  const roster: string[] = []
  const add = (role: string): void => {
    const canonical = canonicalRoleId(role)
    if (canonical === 'router' || !isRoleId(canonical)) return
    if (!roster.includes(canonical)) roster.push(canonical)
  }
  add('pm')
  for (const role of seed) add(role)
  for (const role of TRIAD_BASE_ROLES) add(role)
  if (!roster.some((role) => isDevRoleId(role))) {
    add(DEFAULT_DEV_ROLE)
    notes.push(`铁三角补位: ${DEFAULT_DEV_ROLE}`)
  }
  if (securityTriggered && !roster.includes(SECURITY_ROLE_ID)) {
    add(SECURITY_ROLE_ID)
    notes.push(`安全触发补位: ${SECURITY_ROLE_ID}`)
  }

  const pinned = securityTriggered ? [...TRIAD_BASE_ROLES, SECURITY_ROLE_ID] : [...TRIAD_BASE_ROLES]
  const result = trimToCap(roster, cap, pinned, required)
  if (result.trimmed.length > 0) notes.push(`裁剪: ${result.trimmed.join('、')}`)
  if (result.trimmedRequired.length > 0) {
    notes.push(
      `需要 ${required.length} 人，当前上限 ${sanitizeCap(cap)}，已裁掉 ${result.trimmedRequired.join('、')}`
        + '，这些岗位的阶段将退回 ROLE_FALLBACKS，请提高 maxMembers',
    )
  }
  if (result.overCap) {
    notes.push(`编制上限 ${sanitizeCap(cap)} 低于地板 ${teamFloor(securityTriggered)}，已保留强制岗位`)
  }
  return {
    team: [...normaliseRoster(result.team)],
    trimmed: [...result.trimmed],
    trimmedRequired: [...result.trimmedRequired],
    overCap: result.overCap,
    notes,
  }
}

/**
 * Decides the task family, pipeline and roster.
 *
 * The brief is always routed through `domain/router.assembleTeam`; an explicit
 * `taskType` overrides the family (and therefore the pipeline) while the roster
 * becomes the union of the routed team and that family's default team; an
 * explicit `members` list replaces the seed entirely. Either way the invariants
 * above are re-applied, so a hand-picked roster cannot lose the iron triangle or
 * the security pin.
 */
function decideRoster(
  brief: string,
  input: { readonly taskType?: string; readonly members?: readonly string[]; readonly maxMembers?: number },
  fallbackCap: number,
): RosterDecision {
  const cap = sanitizeCap(input.maxMembers ?? fallbackCap)
  const routed = assembleTeam(brief, cap)
  const reasons: string[] = [`路由: ${routed.reasoning}`]

  let taskType = routed.taskType
  let pipeline = routed.pipeline
  let seed: readonly string[] = routed.team

  const requestedType = optional(input.taskType)
  if (requestedType !== undefined) {
    const def = getTaskType(requestedType)
    if (def === undefined) {
      throw new FactoryToolError(
        `code-factory: 未知任务类型 ${JSON.stringify(requestedType)}。可用类型: ${TASK_TYPE_IDS.join('、')}（省略则由 brief 自动路由）。`,
      )
    }
    taskType = def.id
    pipeline = def.pipeline
    seed = [...routed.team, ...def.team]
    reasons.push(`任务类型覆盖: ${def.id}（${def.label}）→ 流水线 ${def.pipeline}`)
  }

  if (input.members !== undefined && input.members.length > 0) {
    seed = requireKnownRoles(input.members)
    reasons.push(`编制覆盖: 由队长指定 ${seed.join('、')}`)
  }

  const securityTriggered = routed.securityTriggered || securitySignal(brief).triggered
  const shaped = shapeRoster(seed, securityTriggered, cap, requiredRolesFor(taskType, securityTriggered))
  reasons.push(...shaped.notes)
  reasons.push(`最终编制 ${shaped.team.length} 人 / 上限 ${cap} → 流水线 ${pipeline}`)

  return {
    taskType,
    pipeline,
    team: shaped.team,
    securityTriggered,
    trimmed: shaped.trimmed,
    trimmedRequired: shaped.trimmedRequired,
    overCap: shaped.overCap,
    reasons,
  }
}

/* ------------------------------------------------------------------- plan */

/** Arguments of {@link planFactory}. */
export interface PlanFactoryInput {
  readonly brief: string
  readonly name?: string
  readonly taskType?: string
  readonly members?: string[]
  readonly maxMembers?: number
}

/** Result of {@link planFactory} / {@link editFactoryPlan}. */
export interface PlanFactoryResult {
  readonly summary: string
  readonly factoryId: string
  readonly name: string
  readonly brief: string
  readonly taskType: string
  readonly pipeline: string
  readonly phase: string
  readonly planReviewState: string
  readonly securityTriggered: boolean
  readonly maxMembers: number
  readonly team: PlanRoleRow[]
  readonly stages: PlanStageRow[]
  readonly reasoning: string[]
  readonly trimmed: string[]
  /**
   * Roles this task type's template requires that the cap forced out.
   *
   * Separate from {@link trimmed} on purpose: for a template whose every role is
   * required (all of `web_fullstack`), the cap drops required roles and nothing
   * else, so `trimmed` stays empty while the roster is genuinely short — and the
   * stages those roles staff will silently fall back through `ROLE_FALLBACKS`
   * unless somebody raises `maxMembers`.
   */
  readonly trimmedRequired: string[]
  readonly overCap: boolean
  readonly factoryFile: string
  readonly reusedPlan: boolean
  readonly spawnedMembers: number
  readonly childSessions: number
  readonly notes: string[]
  readonly nextAction: string
}

/** Projects one staged record into the plan result the tools return. */
function projectPlan(
  call: ToolCallContext,
  state: FactoryState,
  decision: {
    readonly maxMembers: number
    readonly reasons: readonly string[]
    readonly trimmed: readonly string[]
    readonly trimmedRequired?: readonly string[]
    readonly overCap: boolean
  },
  extra: { readonly reusedPlan: boolean; readonly notes: readonly string[] },
): PlanFactoryResult {
  const childSessions = state.members.filter(
    (member) => typeof member.sessionId === 'string' && member.sessionId !== '',
  ).length
  const trimmedRequired = [...(decision.trimmedRequired ?? [])]
  const notes = [...extra.notes]
  if (trimmedRequired.length > 0) {
    notes.push(
      `编制上限 ${decision.maxMembers} 装不下 ${state.taskType} 模板需要的全部岗位，已裁掉 `
        + `${trimmedRequired.map(roleTitle).join('、')}；这些岗位的阶段会退回 ROLE_FALLBACKS，`
        + '请让用户提高 maxMembers 或接受替补。',
    )
  }
  return {
    summary:
      `工厂 ${state.id}（${state.name}）已 staged：任务类型 ${state.taskType}，编制 ${state.members.length} 人，`
      + `流水线 ${state.pipeline} 共 ${state.stages.length} 阶段。未创建任何子会话（childSessions=${childSessions}）。`
      + ' 把计划完整呈现给用户，本轮结束并等待批准；批准后调用 factory_approve。',
    factoryId: state.id,
    name: state.name,
    brief: state.brief,
    taskType: state.taskType,
    pipeline: state.pipeline,
    phase: state.phase,
    planReviewState: state.planReviewState ?? 'awaiting_review',
    securityTriggered: state.securityTriggered,
    maxMembers: decision.maxMembers,
    team: state.members.map((member) => roleRow(member.role)),
    stages: pipelineRows(state.pipeline),
    reasoning: [...decision.reasons],
    trimmed: [...decision.trimmed],
    trimmedRequired,
    overCap: decision.overCap,
    factoryFile: planPath(call, state.id),
    reusedPlan: extra.reusedPlan,
    spawnedMembers: 0,
    childSessions,
    notes,
    nextAction:
      '把任务类型、每个角色的职责与工件边界、阶段顺序与门禁（含 failGoto / maxRounds）呈现给用户，然后结束本轮等批准。',
  }
}

/** Finds an identical staged plan already owned by this captain (idempotency). */
async function findIdenticalStagedPlan(
  call: ToolCallContext,
  brief: string,
  decision: RosterDecision,
): Promise<FactoryState | undefined> {
  for (const summary of await call.store.list()) {
    if (summary.captainSessionId !== call.callerId) continue
    if (summary.phase !== 'staged') continue
    if (summary.taskType !== decision.taskType) continue
    if (summary.pipeline !== decision.pipeline) continue
    const state = await call.store.load(summary.id)
    if (state === undefined) continue
    if (state.brief !== brief) continue
    if (state.planReviewState !== 'awaiting_review') continue
    if (state.members.map((member) => canonicalRoleId(member.role)).join(',') !== decision.team.join(',')) continue
    return state
  }
  return undefined
}

/**
 * Stage one plan. Creates the factory record (phase `staged`, review state
 * `awaiting_review`) and **nothing else** — no `startContinuable`, no delivery.
 */
export async function planFactory(call: ToolCallContext, input: PlanFactoryInput): Promise<PlanFactoryResult> {
  const brief = required(input.brief, 'brief（用户原始需求）')
  const cap = sanitizeCap(input.maxMembers ?? call.config.maxMembers)
  const decision = decideRoster(
    brief,
    {
      ...(optional(input.taskType) === undefined ? {} : { taskType: optional(input.taskType) }),
      ...(input.members === undefined ? {} : { members: input.members }),
      maxMembers: cap,
    },
    call.config.maxMembers,
  )

  const existing = await findIdenticalStagedPlan(call, brief, decision)
  const notes: string[] = []
  if (existing !== undefined) {
    notes.push(`检测到完全相同的 staged 计划 ${existing.id}，直接复用（幂等）；如需修改请用 factory_edit_plan。`)
    return projectPlan(
      call,
      existing,
      { maxMembers: cap, reasons: decision.reasons, trimmed: decision.trimmed, trimmedRequired: decision.trimmedRequired, overCap: decision.overCap },
      { reusedPlan: true, notes },
    )
  }

  const name = optional(input.name)
  const state = await call.store.create({
    brief,
    ...(name === undefined ? {} : { name }),
    taskType: decision.taskType,
    pipeline: decision.pipeline,
    captainSessionId: call.callerId,
    securityTriggered: decision.securityTriggered,
    members: freshMemberRecords(decision.team),
    stages: freshStageRecords(decision.pipeline),
    phase: 'staged',
    planReviewState: 'awaiting_review',
  })

  notes.push(`工厂目录: ${planPath(call, state.id)}（factory.json + inbox/ + artifacts.json）`)
  if (decision.overCap) notes.push('上限低于地板，强制岗位被保留：请告知用户需要提高 maxMembers 或缩减目标。')

  await captainNote(
    call,
    state.id,
    `[staged 规划] ${state.name}\n任务类型: ${state.taskType}（${state.pipeline}）\n编制: ${decision.team.map(roleTitle).join('、')}\n`
      + `安全触发: ${decision.securityTriggered ? '是（security_eng 不可裁剪）' : '否'}\n${decision.reasons.join('\n')}`,
  )

  return projectPlan(
    call,
    state,
    { maxMembers: cap, reasons: decision.reasons, trimmed: decision.trimmed, trimmedRequired: decision.trimmedRequired, overCap: decision.overCap },
    { reusedPlan: false, notes },
  )
}

/* -------------------------------------------------------------- edit plan */

/** Arguments of {@link editFactoryPlan}. */
export interface EditPlanInput {
  readonly factoryId: string
  readonly brief?: string
  readonly name?: string
  readonly taskType?: string
  readonly members?: string[]
  readonly maxMembers?: number
  readonly note?: string
}

/** Result of {@link editFactoryPlan}. */
export interface EditPlanResult extends PlanFactoryResult {
  readonly changedFields: string[]
  readonly editedAt: number
}

/**
 * Revise a staged plan. Only legal while nothing has been spawned: once a member
 * has a session id the roster is frozen (its brief is already in its context), and
 * the refusal says so instead of silently diverging the plan from the running team.
 */
export async function editFactoryPlan(call: ToolCallContext, input: EditPlanInput): Promise<EditPlanResult> {
  const factoryId = requireFactoryId(input.factoryId)
  const current = await loadFactory(call, factoryId)
  requireCaptainOf(call, current)
  if (current.phase !== 'staged') {
    throw new FactoryToolError(
      `code-factory: 工厂 ${factoryId} 处于 ${current.phase}，只有 staged 计划可编辑。`
        + ' 运行中的调整请用 factory_message / factory_gate 的打回单，而不是改编制。',
    )
  }
  const spawned = current.members.filter(
    (member) => typeof member.sessionId === 'string' && member.sessionId !== '',
  )
  if (spawned.length > 0) {
    throw new FactoryToolError(
      `code-factory: 工厂 ${factoryId} 已有成员会话（${spawned.map((member) => member.role).join('、')}），编制已冻结，不能再用 factory_edit_plan 修改。`,
    )
  }

  const changedFields: string[] = []
  const briefInput = optional(input.brief)
  const nameInput = optional(input.name)
  const typeInput = optional(input.taskType)
  const noteInput = optional(input.note)
  if (briefInput !== undefined) changedFields.push('brief')
  if (nameInput !== undefined) changedFields.push('name')
  if (typeInput !== undefined) changedFields.push('taskType')
  if (input.members !== undefined && input.members.length > 0) changedFields.push('members')
  if (input.maxMembers !== undefined) changedFields.push('maxMembers')
  if (noteInput !== undefined) changedFields.push('note')
  if (changedFields.length === 0) {
    throw new FactoryToolError(
      'code-factory: 没有给出任何要修改的内容（brief / name / taskType / members / maxMembers / note 至少给一项）。',
    )
  }

  const brief = briefInput ?? current.brief
  const cap = sanitizeCap(input.maxMembers ?? call.config.maxMembers)
  const decision = decideRoster(
    brief,
    {
      ...(typeInput === undefined ? {} : { taskType: typeInput }),
      ...(input.members === undefined ? {} : { members: input.members }),
      maxMembers: cap,
    },
    call.config.maxMembers,
  )

  // `brief` / `name` / `taskType` / `pipeline` / `securityTriggered` are readonly on
  // `FactoryState` by contract, so an edit rebuilds the record instead of writing
  // into it — and it must be saved here, because `store.mutate` would persist the
  // object it loaded (and undo the edit).
  const edited = await call.store.withLock(factoryId, async (): Promise<FactoryState> => {
    const fresh = await call.store.loadOrThrow(factoryId)
    if (fresh.captainSessionId !== call.callerId) {
      throw new FactoryToolError(`code-factory: 只有队长能修改工厂 ${factoryId} 的计划。`)
    }
    if (fresh.phase !== 'staged') {
      throw new FactoryToolError(`code-factory: 工厂 ${factoryId} 已不在 staged（当前 ${fresh.phase}），计划已被批准，不能再改。`)
    }
    if (fresh.members.some((member) => typeof member.sessionId === 'string' && member.sessionId !== '')) {
      throw new FactoryToolError(`code-factory: 工厂 ${factoryId} 已有成员会话，编制已冻结。`)
    }
    const next: FactoryState = {
      ...fresh,
      brief,
      ...(nameInput === undefined ? {} : { name: nameInput }),
      taskType: decision.taskType,
      pipeline: decision.pipeline,
      securityTriggered: decision.securityTriggered,
      members: freshMemberRecords(decision.team),
      stages: freshStageRecords(decision.pipeline),
      planReviewState: 'awaiting_review',
      updatedAt: call.store.now(),
    }
    await call.store.save(next, { touch: false })
    return next
  })

  await captainNote(
    call,
    factoryId,
    `[staged 计划修订] ${edited.name}\n改动字段: ${changedFields.join('、')}`
      + `${noteInput === undefined ? '' : `\n用户/队长说明: ${noteInput}`}\n`
      + `编制: ${decision.team.map(roleTitle).join('、')}\n流水线: ${edited.pipeline}（${edited.stages.length} 阶段）\n${decision.reasons.join('\n')}`,
  )

  return {
    ...projectPlan(
      call,
      edited,
      { maxMembers: cap, reasons: decision.reasons, trimmed: decision.trimmed, trimmedRequired: decision.trimmedRequired, overCap: decision.overCap },
      { reusedPlan: false, notes: ['修订后仍处于 awaiting_review：必须重新等待用户批准，再调用 factory_approve。'] },
    ),
    changedFields,
    editedAt: edited.updatedAt,
  }
}

/* --------------------------------------------------------------- dispatch */

/** Renders the reasoning rows of one dispatch plan. */
function decisionRows(plan: StageDispatchPlan): DispatchRow[] {
  return plan.decisions.map((decision) => ({
    role: canonicalRoleId(decision.role),
    title: decision.title,
    action: decision.action,
    reason: decision.reason,
    ok: decision.action !== 'escalate',
    ...(decision.sessionId === undefined ? {} : { sessionId: decision.sessionId }),
  }))
}

/** Renders the executed rows of one dispatch plan. */
function appliedRows(outcome: StageDispatchOutcome): DispatchRow[] {
  return outcome.applied.map((item) => ({
    role: canonicalRoleId(item.role),
    title: roleTitle(item.role),
    action: item.action,
    reason: item.spawn === undefined ? '派发成功' : item.spawn.ok ? item.spawn.detail : item.spawn.error,
    ok: item.ok,
    ...(item.sessionId === undefined ? {} : { sessionId: item.sessionId }),
    ...(item.messageId === undefined ? {} : { messageId: item.messageId }),
    ...(item.mode === undefined ? {} : { mode: item.mode }),
  }))
}

/** Renders the failed rows of one dispatch plan. */
function failedRows(outcome: StageDispatchOutcome): DispatchRow[] {
  return outcome.failed.map((item) => ({
    role: canonicalRoleId(item.role),
    title: roleTitle(item.role),
    action: item.action,
    reason: item.error ?? '派发失败',
    ok: false,
    ...(item.sessionId === undefined ? {} : { sessionId: item.sessionId }),
    ...(item.error === undefined ? {} : { error: item.error }),
  }))
}

/** Upstream artifacts of a stage, for the dispatch text. */
async function upstreamArtifacts(call: ToolCallContext, factoryId: string): Promise<string[]> {
  const artifacts = await call.store.listArtifacts(factoryId)
  return artifacts.slice(-UPSTREAM_ARTIFACT_LIMIT).map((artifact) => artifact.path)
}

/**
 * Writes the mailbox copies of one applied dispatch plan.
 *
 * The mailbox line *is* the durable notification (and the cockpit's feed source),
 * so nothing else has to be recorded for the UI to see a dispatch.
 */
async function mailAppliedDispatch(
  call: ToolCallContext,
  factoryId: string,
  stageId: string,
  round: number,
  outcome: StageDispatchOutcome,
  kind: MessageKind,
): Promise<void> {
  for (const item of outcome.applied) {
    await postMail(call, factoryId, {
      id: randomUUID(),
      from: 'captain',
      to: canonicalRoleId(item.role),
      content: item.text ?? `派发 ${stageId}（第 ${round} 轮）`,
      kind,
      stage: stageId,
      round,
      ...(item.ok ? { deliveredAt: call.store.now() } : {}),
    })
  }
}

/* --------------------------------------------------------------- approve */

/** Arguments of {@link approveFactory}. */
export interface ApproveFactoryInput {
  readonly factoryId: string
}

/** Result of {@link approveFactory}. */
export interface ApproveFactoryResult {
  readonly summary: string
  readonly factoryId: string
  readonly phase: string
  readonly alreadyApproved: boolean
  readonly approvedAt?: number
  readonly stageId?: string
  readonly stageName?: string
  readonly round?: number
  readonly planned: number
  readonly decisions: DispatchRow[]
  readonly applied: DispatchRow[]
  readonly failed: DispatchRow[]
  readonly spawned: string[]
  readonly missingRoles: string[]
  readonly escalate: boolean
  readonly notes: string[]
  readonly nextAction: string
}

/**
 * Approve a staged plan: the ONLY transition that creates member sessions.
 *
 * Idempotent by construction: a factory already `running` returns its current
 * phase without dispatching again, and the dispatch itself is planned by the
 * scheduler's anti-duplicate rules (a `working` member or an unsettled attempt is
 * never dispatched twice).
 */
export async function approveFactory(call: ToolCallContext, input: ApproveFactoryInput): Promise<ApproveFactoryResult> {
  const factoryId = requireFactoryId(input.factoryId)
  const existing = await loadFactory(call, factoryId)
  requireCaptainOf(call, existing)

  if (existing.phase === 'running') {
    return {
      summary: `工厂 ${factoryId} 已经是 running（此前已批准，approvedAt=${existing.approvedAt ?? '未知'}）——本次调用未创建任何新成员（幂等）。`,
      factoryId,
      phase: existing.phase,
      alreadyApproved: true,
      ...(existing.approvedAt === undefined ? {} : { approvedAt: existing.approvedAt }),
      planned: 0,
      decisions: [],
      applied: [],
      failed: [],
      spawned: [],
      missingRoles: [],
      escalate: false,
      notes: ['重复 approve 不会重复 spawn：调度器只会派发当前阶段还缺的成员。'],
      nextAction: '用 factory_status 查看成员/阶段，或直接 factory_dispatch 推进当前阶段。',
    }
  }
  if (existing.phase === 'halted') {
    throw new FactoryToolError(`code-factory: 工厂 ${factoryId} 已暂停（halted）。先 factory_resume（附原因）再继续。`)
  }
  if (existing.phase !== 'staged') {
    throw new FactoryToolError(`code-factory: 工厂 ${factoryId} 处于 ${existing.phase}，无法批准（只有 staged 计划需要批准）。`)
  }

  const probes = schedulerProbes(call.plugin)
  const outcome = await mutateFactory(call, factoryId, async (state) => {
    if (state.captainSessionId !== call.callerId) {
      throw new FactoryToolError(`code-factory: 只有队长能批准工厂 ${factoryId} 的计划。`)
    }
    if (state.phase !== 'staged') {
      return {
        approvedNow: false as const,
        plan: undefined,
        applied: undefined,
        approvedAt: state.approvedAt,
      }
    }
    transitionPhase(state, 'running', call.store.now())
    state.approvedAt = call.store.now()
    delete state.planReviewState

    const upstream = await upstreamArtifacts(call, factoryId)
    const plan = planStageDispatch({
      state,
      attempts: ledgerFor(state),
      now: call.store.now(),
      isLive: probes.isLive,
      isRunning: probes.isRunning,
      upstreamArtifacts: upstream,
    })
    const applied = await applyStageDispatch(call.plugin, call.caller, state, plan, {
      provider: call.config.memberProvider,
      signal: call.signal,
      memberDepth: call.config.memberMaxDepth,
      now: () => call.store.now(),
      upstreamArtifacts: upstream,
    })
    recordPlanAttempts(state, plan, applied, call.store.now())
    return { approvedNow: true as const, plan, applied, approvedAt: state.approvedAt }
  })

  const { value, state } = outcome
  if (!value.approvedNow || value.plan === undefined || value.applied === undefined) {
    return {
      summary: `工厂 ${factoryId} 已经在 ${state.phase}，本次 approve 未重复派发（幂等）。`,
      factoryId,
      phase: state.phase,
      alreadyApproved: true,
      planned: 0,
      decisions: [],
      applied: [],
      failed: [],
      spawned: [],
      missingRoles: [],
      escalate: false,
      notes: [],
      nextAction: '用 factory_status 查看当前阶段与成员状态。',
    }
  }

  const plan = value.plan
  const applied = value.applied
  await mailAppliedDispatch(call, factoryId, plan.stageId, plan.round, applied, 'dispatch')

  const notes = [...plan.notes]
  if (applied.failed.length > 0) notes.push('有派发失败：成员记录里的 spawnError 会说明原因，可再调用 factory_dispatch 重试。')
  if (plan.escalate) notes.push('调度器判定当前阶段需要人工介入（缺角色 / 轮次用尽 / 成员 BLOCKED）。')

  return {
    summary:
      `工厂 ${factoryId} 已批准并进入 running：${plan.stageName}（\`${plan.stageId}\`）第 ${plan.round} 轮，`
      + `派发 ${applied.applied.length} 项成功${applied.failed.length > 0 ? `、${applied.failed.length} 项失败` : ''}。`
      + (plan.escalate ? ' 需要人工介入。' : ' 等成员用 factory_report 回报后再 factory_gate 裁决。'),
    factoryId,
    phase: state.phase,
    alreadyApproved: false,
    approvedAt: value.approvedAt,
    stageId: plan.stageId,
    stageName: plan.stageName,
    round: plan.round,
    planned: plan.dispatches.length,
    decisions: decisionRows(plan),
    applied: appliedRows(applied),
    failed: failedRows(applied),
    spawned: applied.spawned.map(canonicalRoleId),
    missingRoles: plan.missingRoles.map(canonicalRoleId),
    escalate: plan.escalate,
    notes,
    nextAction: plan.escalate
      ? '向用户说明卡点（缺角色 / 轮次用尽 / 成员阻塞），等人工决定，不要自行绕过门禁。'
      : `等 ${plan.staffing.assigned.map(roleTitle).join('、')} 提交工件并 factory_report；随后 factory_gate 裁决 ${plan.stageId}。`,
  }
}

/* --------------------------------------------------------------- dispatch */

/** Arguments of {@link dispatchFactory}. */
export interface DispatchFactoryInput {
  readonly factoryId: string
  readonly stageId?: string
  readonly findings?: string[]
  readonly note?: string
}

/** Result of {@link dispatchFactory}. */
export interface DispatchFactoryResult {
  readonly summary: string
  readonly factoryId: string
  readonly phase: string
  readonly known: boolean
  readonly stageId: string
  readonly stageName: string
  readonly round: number
  readonly parallel: boolean
  readonly humanApproval: boolean
  readonly planned: number
  readonly decisions: DispatchRow[]
  readonly applied: DispatchRow[]
  readonly failed: DispatchRow[]
  readonly waiting: DispatchRow[]
  readonly skipped: DispatchRow[]
  readonly spawned: string[]
  readonly missingRoles: string[]
  readonly escalate: boolean
  readonly notes: string[]
  readonly nextAction: string
}

/**
 * Runs one dispatch cycle for the current (or an explicitly named) stage.
 *
 * This is the "wake the people who have work now" operation: the scheduler picks
 * the first non-passed stage, resolves its roles against the real roster with the
 * fallback ladder, and only the roles with actual work are spawned / woken /
 * reworked.
 */
export async function dispatchFactory(call: ToolCallContext, input: DispatchFactoryInput): Promise<DispatchFactoryResult> {
  const factoryId = requireFactoryId(input.factoryId)
  const head = await loadFactory(call, factoryId)
  requireCaptainOf(call, head)
  if (head.phase === 'staged') {
    throw new FactoryToolError(`code-factory: 工厂 ${factoryId} 还在 staged —— 必须先拿到用户明确批准，再 factory_approve；本轮不要派发。`)
  }
  if (head.phase === 'halted') {
    throw new FactoryToolError(`code-factory: 工厂 ${factoryId} 已暂停（halted）—— 先 factory_resume 再派发。`)
  }
  if (head.phase !== 'running') {
    throw new FactoryToolError(`code-factory: 工厂 ${factoryId} 处于 ${head.phase}，不再有可派发的阶段。`)
  }

  const stageId = optional(input.stageId)
  if (stageId !== undefined && getStage(head.pipeline, stageId) === undefined) {
    throw new FactoryToolError(
      `code-factory: 流水线 ${head.pipeline} 没有阶段 ${JSON.stringify(stageId)}。可用阶段: ${stageIds(head.pipeline).join('、')}。`,
    )
  }
  const findings = (input.findings ?? []).map((item) => String(item).trim()).filter((item) => item !== '')
  const note = optional(input.note)

  const probes = schedulerProbes(call.plugin)
  const { value, state } = await mutateFactory(call, factoryId, async (current) => {
    if (current.captainSessionId !== call.callerId) {
      throw new FactoryToolError(`code-factory: 只有队长能派发工厂 ${factoryId} 的阶段。`)
    }
    if (current.phase !== 'running') {
      throw new FactoryToolError(`code-factory: 工厂 ${factoryId} 处于 ${current.phase}，不能派发。`)
    }
    const upstream = await upstreamArtifacts(call, factoryId)
    // Inside this callback the live record is `current`; the outer `state` from
    // `const { value, state } = await mutateFactory(...)` is still in its temporal
    // dead zone here, so reaching for it is a ReferenceError, not a state read.
    const plan = planStageDispatch({
      state: current,
      attempts: ledgerFor(current),
      now: call.store.now(),
      isLive: probes.isLive,
      isRunning: probes.isRunning,
      ...(stageId === undefined ? {} : { stageId }),
      ...(findings.length === 0 ? {} : { reworkFindings: findings }),
      upstreamArtifacts: upstream,
    })
    const applied = await applyStageDispatch(call.plugin, call.caller, current, plan, {
      provider: call.config.memberProvider,
      signal: call.signal,
      memberDepth: call.config.memberMaxDepth,
      now: () => call.store.now(),
      upstreamArtifacts: upstream,
    })
    recordPlanAttempts(current, plan, applied, call.store.now())
    return { plan, applied }
  })

  const { plan, applied } = value
  if (plan.known && applied.applied.length > 0) {
    await mailAppliedDispatch(call, factoryId, plan.stageId, plan.round, applied, 'dispatch')
  }
  if (note !== undefined) {
    await captainNote(call, factoryId, `[派发备注] ${note}`, 'system', { stage: plan.stageId, round: plan.round })
  }

  const decisions = decisionRows(plan)

  return {
    summary: plan.known
      ? `${plan.summary}${applied.applied.length > 0 ? `；${applied.summary}` : ''}`
      : `工厂 ${factoryId} 没有待派发的阶段（全部 passed 或停在门禁裁决）——可以 factory_dod_check / factory_deliver。`,
    factoryId,
    phase: state.phase,
    known: plan.known,
    stageId: plan.stageId,
    stageName: plan.stageName,
    round: plan.round,
    parallel: plan.parallel,
    humanApproval: plan.humanApproval,
    planned: plan.dispatches.length,
    decisions,
    applied: appliedRows(applied),
    failed: failedRows(applied),
    waiting: decisions.filter((row) => row.action === 'wait'),
    skipped: decisions.filter((row) => row.action === 'skip'),
    spawned: applied.spawned.map(canonicalRoleId),
    missingRoles: plan.missingRoles.map(canonicalRoleId),
    escalate: plan.escalate,
    notes: [...plan.notes],
    nextAction: plan.escalate
      ? '向用户说明卡点，等人工决定；不要自己替成员完成工作。'
      : plan.dispatches.length > 0
        ? `等 ${plan.staffing.assigned.map(roleTitle).join('、')} 用 factory_report 回报，再 factory_gate 裁决 ${plan.stageId}。`
        : applied.failed.length > 0
          ? '有派发失败：factory_status 的成员行里有 spawnError，修好后重试 factory_dispatch。'
          // No dispatch was needed because nothing is dispatchable *right now*.
          // That is exactly the case a bare "don't re-dispatch" hint gets wrong: a
          // stage parked at its gate needs `factory_gate`, not another dispatch.
          : nextActionFor(state),
  }
}

/* ------------------------------------------------------------------- gate */

/** How one gate failure is rolled back. */
interface RollbackReport {
  readonly target: string
  readonly roles: string[]
  readonly resetStages: string[]
}

/** Rolls the pipeline back for a failed gate and reports who owns the rework. */
function rollbackFor(state: FactoryState, def: StageDef, currentIndex: number): RollbackReport {
  const target = def.failGoto ?? def.id
  const targetIndex = stageIndex(state.pipeline, target)
  const from = targetIndex >= 0 ? targetIndex : currentIndex
  const resetStages: string[] = []
  for (let index = from; index < currentIndex; index += 1) {
    const rec = state.stages[index]
    if (rec === undefined) continue
    transitionStage(rec, 'pending')
    resetStages.push(rec.id)
  }
  const targetRec = targetIndex >= 0 ? state.stages[targetIndex] : undefined
  if (targetRec !== undefined && targetRec.id !== def.id) {
    transitionStage(targetRec, 'pending')
    targetRec.round += 1
    resetStages.push(targetRec.id)
  }
  const targetDef = getStage(state.pipeline, target) ?? def
  const staffing = resolveStageRoles(targetDef, state.members.map((member) => member.role))
  const roles = staffing.assigned.length > 0 ? staffing.assigned : [...targetDef.roles]
  return { target, roles: roles.map(canonicalRoleId), resetStages }
}

/**
 * The verdict one gate evaluation produced, before it is projected for the tool.
 *
 * The stage status itself is already written into the record inside the same lock
 * window, so the verdict only carries what the tool result needs.
 */
interface StageVerdict {
  readonly action: GateAction
  readonly round: number
  readonly rollback: RollbackReport | undefined
  readonly woken: string[]
  readonly dodSummary: DodSummaryRow | undefined
  readonly dodItems: DodItemRow[] | undefined
}

/** Arguments of {@link gateFactory}. */
export interface GateFactoryInput {
  readonly factoryId: string
  readonly stageId?: string
  readonly findings?: string[]
  readonly humanConfirm?: boolean
  readonly minCommits?: number
}

/** Result of {@link gateFactory}. */
export interface GateFactoryResult {
  readonly summary: string
  readonly factoryId: string
  readonly action: string
  readonly phase: string
  readonly stageId: string
  readonly stageName: string
  readonly gateType: string
  readonly ok: boolean
  readonly detail: string
  readonly round: number
  readonly maxRounds: number
  readonly humanApproval: boolean
  readonly needsHumanConfirm: boolean
  readonly rejectedTo?: string
  readonly resetStages: string[]
  readonly findings: string[]
  readonly notifiedRoles: string[]
  readonly wokenRoles: string[]
  readonly refusedCommands: string[]
  readonly commands: CommandRow[]
  readonly dod?: DodSummaryRow
  readonly dodItems?: DodItemRow[]
  readonly nextStage?: string
  readonly nextStageName?: string
  readonly notes: string[]
  readonly nextAction: string
}

/**
 * Adjudicates one stage's gate with real evidence and applies the verdict.
 *
 * `advance` marks the stage passed; `reject` rolls back to `failGoto`, increments
 * the round and writes the corrective list (plus a rework turn) to the responsible
 * roles; `escalate` is the same rollback with the human in the loop because
 * `round >= maxRounds`; `await_approval` parks a `humanApproval` stage until the
 * user confirms; `delivered` means the last stage passed and only the DoD audit
 * and `factory_deliver` remain.
 */
export async function gateFactory(call: ToolCallContext, input: GateFactoryInput): Promise<GateFactoryResult> {
  const factoryId = requireFactoryId(input.factoryId)
  const head = await loadFactory(call, factoryId)
  requireCaptainOf(call, head)
  if (head.phase === 'staged') {
    throw new FactoryToolError(`code-factory: 工厂 ${factoryId} 还在 staged —— 门禁裁决只对已批准（running）的工厂有意义。`)
  }
  if (head.phase === 'halted') {
    throw new FactoryToolError(`code-factory: 工厂 ${factoryId} 已暂停（halted）—— 先 factory_resume 再裁决。`)
  }
  if (head.phase !== 'running') {
    throw new FactoryToolError(`code-factory: 工厂 ${factoryId} 处于 ${head.phase}，没有待裁决阶段。`)
  }

  const requestedStage = optional(input.stageId)
  const selected = requestedStage === undefined ? selectDispatchStage(head) : undefined
  const stageIdResolved = requestedStage ?? selected?.rec.id
  if (stageIdResolved === undefined) {
    const dod = head.dod.length === 0 ? undefined : summarizeDodStates(head.dod, head.securityTriggered)
    return {
      summary: `工厂 ${factoryId} 的流水线所有阶段都已 passed —— 没有可裁决的门禁。下一步是 factory_dod_check（DoD 七条）后 factory_deliver。`,
      factoryId,
      action: 'delivered',
      phase: head.phase,
      stageId: '',
      stageName: '',
      gateType: 'dod',
      ok: true,
      detail: '所有阶段已通过',
      round: 0,
      maxRounds: 0,
      humanApproval: false,
      needsHumanConfirm: false,
      resetStages: [],
      findings: [],
      notifiedRoles: [],
      wokenRoles: [],
      refusedCommands: [],
      commands: [],
      ...(dod === undefined ? {} : { dod }),
      notes: ['流水线已全部通过；交付前必须跑 DoD 总验收。'],
      nextAction: '调用 factory_dod_check；七条全绿后 factory_deliver。',
    }
  }
  const def = getStage(head.pipeline, stageIdResolved)
  const rec = head.stages.find((stage) => stage.id === stageIdResolved)
  if (def === undefined || rec === undefined) {
    throw new FactoryToolError(
      `code-factory: 工厂 ${factoryId} 的流水线 ${head.pipeline} 里没有阶段 ${JSON.stringify(stageIdResolved)}。可用阶段: ${stageIds(head.pipeline).join('、')}。`,
    )
  }

  const confirm = input.humanConfirm === true
  const findings = (input.findings ?? []).map((item) => String(item).trim()).filter((item) => item !== '')
  const runner = gateRunnerFor(call, call.config.allowNodeFallback)

  // Human-approval short circuit: the stored verdict is durable evidence, so a
  // confirmed approval does not re-run the stage's commands (no double side
  // effects on the deliver stage).
  const storedPass = rec.status === 'gate' && rec.lastGate?.ok === true
  const runnerOutput = confirm && storedPass
    ? undefined
    : await runner.runGateDetailed(def.gate, {
        pipeline: head.pipeline,
        stageId: def.id,
        round: rec.round,
        securityTriggered: head.securityTriggered,
        ...(input.minCommits === undefined ? {} : { minCommits: input.minCommits }),
        signal: call.signal,
      })

  const evaluation = runnerOutput?.evaluation
  const gateOk = runnerOutput === undefined ? true : evaluation?.ok === true
  const detail = runnerOutput === undefined
    ? `用户已确认 humanApproval 阶段「${def.name}」的产出（沿用上一轮门禁证据）`
    : (evaluation?.detail ?? '门禁未给出结论')
  const pendingEvidence = evaluation?.needsExecution === true
  const dodSummary = runnerOutput?.dod === undefined
    ? undefined
    : summarizeDodAudit(runnerOutput.dod.audit.summary)
  const dodItemRows = runnerOutput?.dod === undefined ? undefined : dodRows(runnerOutput.dod.audit.results)

  const probes = schedulerProbes(call.plugin)
  const { value, state } = await mutateFactory(call, factoryId, async (current): Promise<StageVerdict> => {
    if (current.captainSessionId !== call.callerId) {
      throw new FactoryToolError(`code-factory: 只有队长能裁决工厂 ${factoryId} 的门禁。`)
    }
    if (current.phase !== 'running') {
      throw new FactoryToolError(`code-factory: 工厂 ${factoryId} 处于 ${current.phase}，不能裁决门禁。`)
    }
    const stageRec = current.stages.find((stage) => stage.id === def.id)
    if (stageRec === undefined) throw new FactoryToolError(`code-factory: 状态记录缺少阶段 ${def.id}。`)
    const now = call.store.now()
    stageRec.lastGate = {
      type: evaluation?.type ?? def.gate.type,
      ok: gateOk,
      detail,
      at: evaluation?.at ?? now,
      ...(evaluation?.exitCode === undefined ? {} : { exitCode: evaluation.exitCode }),
      ...(def.gate.artifact === undefined ? {} : { artifact: def.gate.artifact }),
    }
    if (runnerOutput?.dod !== undefined) {
      // `status` rides along with `ok`: the two answer different questions, and
      // a row persisted without it would read back as "passed or failed" with a
      // skipped audit looking like a pass. See `H5` / `dodStatusOf`.
      current.dod = runnerOutput.dod.audit.results.map((item) => ({
        id: item.id,
        label: item.label,
        ok: item.ok,
        status: item.status,
        evidence: item.evidence,
      }))
    }

    // 1. humanApproval that has not been confirmed parks the stage.
    if (gateOk && def.humanApproval === true && !confirm) {
      transitionStage(stageRec, 'gate', now)
      return { action: 'await_approval', round: stageRec.round, rollback: undefined, woken: [], dodSummary, dodItems: dodItemRows }
    }

    // 2. pass.
    if (gateOk) {
      transitionStage(stageRec, 'passed', now)
      return {
        action: isFinalStage(current.pipeline, def.id) ? 'delivered' : 'advance',
        round: stageRec.round,
        rollback: undefined,
        woken: [],
        dodSummary,
        dodItems: dodItemRows,
      }
    }

    // 3. failure: record the round, roll back, then rework or escalate.
    stageRec.round += 1
    stageRec.endedAt = now
    const exhausted = def.maxRounds > 0 && stageRec.round >= def.maxRounds
    const currentIndex = stageIndex(current.pipeline, def.id)
    transitionStage(stageRec, 'rejected', now)
    const rollback = rollbackFor(current, def, currentIndex >= 0 ? currentIndex : 0)
    // `current`, not the outer `state`: this runs INSIDE the mutateFactory
    // callback, where the outer destructuring target is still in its temporal
    // dead zone. Reading it threw `ReferenceError: Cannot access 'state' before
    // initialization`, so a missing-evidence gate crashed instead of rejecting —
    // and because the throw happened before the save, the record was left
    // byte-identical, which made the whole rework loop unreachable.
    for (const role of def.roles) settleAttempts(current, role, def.id, call.store.now())

    if (exhausted) {
      return { action: 'escalate', round: stageRec.round, rollback, woken: [], dodSummary, dodItems: dodItemRows }
    }

    // Wake the responsible role with a rework turn and an attempt entry, so a
    // following factory_dispatch will not hand out the same work twice.
    const focus: MemberDispatchFocus = {
      stageId: rollback.target,
      round: stageRec.round,
      rework: {
        round: stageRec.round,
        findings: findings.length > 0 ? findings : [detail],
        gateDetail: detail,
        ...(def.failGoto === undefined ? {} : { failGoto: def.failGoto }),
      },
    }
    const woken: string[] = []
    for (const role of rollback.roles) {
      const roleDef = getRole(role)
      const member = findMember(current, role)
      if (roleDef === undefined || member?.sessionId === undefined || member.sessionId === '') continue
      const send = await dispatchToMember(call.plugin, call.caller, roleDef, current, call.signal, {
        focus,
        rework: true,
        mode: 'steer',
        now: () => call.store.now(),
      })
      if (!send.ok) continue
      woken.push(role)
      recordAttempt(
        current,
        {
          stageId: rollback.target,
          round: stageRec.round,
          role,
          kind: 'rework',
          sessionId: member.sessionId,
        },
        call.store.now(),
      )
    }
    return { action: 'reject', round: stageRec.round, rollback, woken, dodSummary, dodItems: dodItemRows }
  })

  const action = value.action
  const round = value.round
  const rollback = value.rollback
  const wokenRoles = value.woken
  const nextStageDef = action === 'advance' ? getPipeline(state.pipeline)[stageIndex(state.pipeline, def.id) + 1] : undefined

  // Mailbox: the corrective list goes to every responsible role of the target
  // stage; the captain's own inbox gets the audit line.
  const notified: string[] = []
  if (rollback !== undefined) {
    const text = [
      `【门禁打回 · ${def.name}（${def.id}）第 ${round} 轮】`,
      `门禁类型: ${def.gate.type}；判定: ${detail}`,
      action === 'escalate'
        ? `打回轮次已用尽（${round}/${def.maxRounds}）：已升级人工，不要自行返工后宣称通过。`
        : `回退到阶段: ${rollback.target}（failGoto）；按下述清单修正后重新提交。`,
      findings.length > 0 ? `整改清单:\n${findings.map((item, index) => `${index + 1}. ${item}`).join('\n')}` : '',
      `重置的阶段: ${rollback.resetStages.join('、') || '（无）'}`,
    ]
      .filter((line) => line !== '')
      .join('\n')
    for (const role of rollback.roles) {
      await postMail(call, factoryId, {
        id: randomUUID(),
        from: 'captain',
        to: role,
        content: text,
        kind: action === 'escalate' ? 'system' : 'reject',
        stage: rollback.target,
        round,
        ...(wokenRoles.includes(role) ? { deliveredAt: call.store.now() } : {}),
      })
      notified.push(role)
    }
  }
  await captainNote(
    call,
    factoryId,
    `[门禁裁决] ${def.name}(${def.id}) → ${action}；第 ${round}/${def.maxRounds} 轮；${detail}`,
    action === 'reject' ? 'reject' : 'system',
    { stage: def.id, round },
  )

  // Register the stage's own artifacts (only the ones that really exist).
  const registered = await registerGateArtifacts(call, state, def, rollback?.roles[0] ?? def.roles[0] ?? 'captain')

  const notes: string[] = []
  if (rec.status === 'passed' && runnerOutput !== undefined) {
    notes.push('该阶段此前已 passed：本次按当前工件重新核验，结论覆盖上一次。')
  }
  if (pendingEvidence) {
    notes.push('门禁仍有未能执行的检查（无可用命令执行器，或命令被模板白名单拒绝）：这不是通过，按未达标处理。')
  }
  if (runnerOutput !== undefined && runnerOutput.refused.length > 0) {
    notes.push(`被拒绝执行的命令 ${runnerOutput.refused.length} 条 —— 命令只能来自流水线模板，不接受自由指定。`)
  }
  if (registered.length > 0) notes.push(`已登记工件: ${registered.join('、')}`)

  const summary =
    action === 'advance'
      ? `阶段 ${def.name}(${def.id}) 门禁通过 → advance${nextStageDef === undefined ? '' : `；下一阶段 ${nextStageDef.name}(${nextStageDef.id})，用 factory_dispatch 派发。`}`
      : action === 'delivered'
        ? `阶段 ${def.name}(${def.id}) 是最后一个阶段且门禁通过 → delivered：接下来 factory_dod_check，然后 factory_deliver。`
        : action === 'await_approval'
          ? `阶段 ${def.name}(${def.id}) 门禁已通过，但这是人工审批点（humanApproval）→ await_approval：把产出呈现给用户，拿到明确确认后再调用 factory_gate（humanConfirm=true）。`
          : action === 'reject'
            ? `阶段 ${def.name}(${def.id}) 门禁未通过（第 ${round} 轮）→ reject：已回退到 ${rollback?.target ?? def.id}，整改清单已发往 ${notified.map(roleTitle).join('、') || '责任角色'}。`
            : `阶段 ${def.name}(${def.id}) 门禁未通过且轮次已用尽（${round}/${def.maxRounds}）→ escalate：升级人工，禁止自行判通过。`

  return {
    summary,
    factoryId,
    action,
    phase: state.phase,
    stageId: def.id,
    stageName: def.name,
    gateType: def.gate.type,
    ok: gateOk,
    detail,
    round,
    maxRounds: def.maxRounds,
    humanApproval: def.humanApproval === true,
    needsHumanConfirm: action === 'await_approval',
    ...(rollback === undefined ? {} : { rejectedTo: rollback.target }),
    resetStages: rollback?.resetStages ?? [],
    findings,
    notifiedRoles: notified,
    wokenRoles,
    refusedCommands: [...(runnerOutput?.refused ?? [])],
    commands: commandRows(runnerOutput?.outcomes ?? []),
    ...(value.dodSummary === undefined ? {} : { dod: value.dodSummary }),
    ...(value.dodItems === undefined ? {} : { dodItems: value.dodItems }),
    ...(nextStageDef === undefined ? {} : { nextStage: nextStageDef.id, nextStageName: nextStageDef.name }),
    notes,
    nextAction:
      action === 'advance'
        ? `factory_dispatch 派发 ${nextStageDef?.id ?? '下一阶段'}（若它是 humanApproval，裁决前先问用户）。`
        : action === 'delivered'
          ? 'factory_dod_check → factory_deliver。'
          : action === 'await_approval'
            ? '把阶段产出与门禁证据呈现给用户，等明确确认；不要替用户拍板。'
            : action === 'reject'
              ? `等 ${notified.map(roleTitle).join('、') || '责任角色'} 按整改清单返工并 factory_report，然后重新 factory_gate。`
              : '把门禁原话、整改清单与轮次用尽的事实报给用户，等人工决定（放宽范围 / 手工修复 / 终止）。',
  }
}

/** Every artifact path a gate tree references. */
function gateArtifacts(def: StageDef): string[] {
  const found: string[] = []
  const walk = (gate: StageDef['gate']): void => {
    if (gate.artifact !== undefined && !found.includes(gate.artifact)) found.push(gate.artifact)
    for (const child of gate.checks ?? []) walk(child)
  }
  walk(def.gate)
  return found
}

/** Registers the stage's artifacts that really exist on disk. */
async function registerGateArtifacts(
  call: ToolCallContext,
  state: FactoryState,
  def: StageDef,
  by: string,
): Promise<string[]> {
  const registered: string[] = []
  for (const relative of gateArtifacts(def)) {
    try {
      await call.store.primitives.stat(call.store.workspacePath(relative))
    } catch {
      continue
    }
    try {
      await call.store.registerArtifact(state.id, { path: relative, by: canonicalRoleId(by), stage: def.id }, { lock: true })
      registered.push(relative)
    } catch (error) {
      logLine(call.plugin, 'warn', `登记工件 ${relative} 失败: ${jsonText(String(error))}`)
    }
  }
  return registered
}

/* ----------------------------------------------------------------- status */

/** Arguments of {@link readFactoryStatus}. */
export interface StatusFactoryInput {
  readonly factoryId?: string
  readonly sessionId?: string
  readonly feedLimit?: number
}

/** One unread-count row. */
export interface UnreadRow {
  readonly key: string
  readonly unread: number
}

/** One feed row. */
export interface FeedRow {
  readonly id: string
  readonly from: string
  readonly to: string
  readonly content: string
  readonly ts: number
  readonly status: string
  readonly kind?: string
  readonly stage?: string
}

/** One index row. */
export interface FactoryIndexRow {
  readonly id: string
  readonly name: string
  readonly phase: string
  readonly taskType: string
  readonly pipeline: string
  readonly updatedAt: number
}

/** One roster row whose recorded status no longer matches the executor probe. */
export interface StaleMemberRow {
  readonly role: string
  /** The status recorded in `factory.json` (always `working` or `rework` here). */
  readonly status: string
  /** Durable member session id the probe answered about (may be empty). */
  readonly sessionId: string
  /** Stage the member claimed to be working on, when it recorded one. */
  readonly stage?: string
  readonly reason: string
}

/**
 * **Read-only** explanation of members whose status nobody is executing.
 *
 * Two buckets, because they demand different actions from the captain:
 *
 *  - `stale`（已过期，probe verdict `gone`）— 执行者不在场：`factory_dispatch` 会把状态收敛为
 *    `idle` 并按 stranded 恢复重新派发；本轮 `factory_status` 只解释、不改。
 *  - `uncertain`（待确认，probe verdict `unknown`）— 本 composition 没有可用的 liveness 探针
 *    （或成员没有会话 id），无法判定执行者是否在场：不要据此下"卡死"的结论。
 *
 * The wording and the criteria come from `runtime/scheduler` (`reconcileStrandedMembers` /
 * `memberExecutorVerdict`), so the explanation cannot drift from what a dispatch will do.
 */
export interface ExecutorAudit {
  readonly stale: StaleMemberRow[]
  readonly uncertain: StaleMemberRow[]
  readonly note: string
}

/** Result of {@link readFactoryStatus}. */
export interface StatusFactoryResult {
  readonly summary: string
  readonly scope: string
  readonly workspace: string
  readonly stateDir: string
  readonly factoryId?: string
  readonly name?: string
  readonly phase?: string
  readonly taskType?: string
  readonly pipeline?: string
  readonly planReviewState?: string
  readonly securityTriggered?: boolean
  readonly brief?: string
  readonly captainSessionId?: string
  readonly factoryFile?: string
  readonly deliveryPath?: string
  readonly members?: StatusMemberRow[]
  readonly stages?: StatusStageRow[]
  readonly currentStage?: string
  readonly dod?: DodSummaryRow
  readonly dodItems?: DodItemRow[]
  readonly artifacts?: ArtifactRecord[]
  readonly unread?: UnreadRow[]
  readonly feed?: FeedRow[]
  readonly factories?: FactoryIndexRow[]
  readonly executorAudit?: ExecutorAudit
  readonly notes: string[]
  readonly nextAction: string
}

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
function dodStateStatus(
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
function summarizeDodStates(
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
function summarizeDodAudit(summary: {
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
function dodRows(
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
function dodStateRows(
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

/**
 * Reads the durable truth for one factory (or the workspace index).
 *
 * With no `factoryId` the newest factory owned by the caller is used; a member
 * session resolves through its own roster row; an explicit `sessionId` is only
 * ever compared for equality (it never becomes a path).
 */
export async function readFactoryStatus(call: ToolCallContext, input: StatusFactoryInput): Promise<StatusFactoryResult> {
  const requestedId = optional(input.factoryId)
  const requestedSession = optional(input.sessionId)
  const feedLimit = optionalCount(input.feedLimit) ?? call.config.feedLimit

  const index: FactoryIndexRow[] = (await call.store.list()).map((summary) => ({
    id: summary.id,
    name: summary.name,
    phase: summary.phase,
    taskType: summary.taskType,
    pipeline: summary.pipeline,
    updatedAt: summary.updatedAt,
  }))

  const notes: string[] = []
  let state: FactoryState | undefined
  if (requestedId !== undefined) {
    state = await loadFactory(call, requireFactoryId(requestedId))
  } else if (requestedSession !== undefined) {
    for (const summary of await call.store.list()) {
      if (summary.captainSessionId !== requestedSession) continue
      const loaded = await call.store.load(summary.id)
      if (loaded !== undefined) {
        state = loaded
        break
      }
    }
    if (state === undefined) {
      notes.push(`会话 ${requestedSession} 在本工作区不是任何工厂的队长；已回退到当前会话自己的工厂。`)
    }
  }
  if (state === undefined) {
    const member = await findMemberFactoryForCall(call)
    if (member !== undefined) {
      state = member.state
      notes.push(`当前会话是工厂 ${state.id} 的成员（角色 ${canonicalRoleId(member.member.role)}）。`)
    }
  }
  if (state === undefined) state = await findCaptainFactoryForCall(call)

  if (state === undefined) {
    return {
      summary:
        index.length === 0
          ? `工作区 ${call.workspace} 下还没有任何 code-factory 工厂 —— 用 factory_plan 建立 staged 规划。`
          : `当前会话还没有自己的工厂；本工作区共有 ${index.length} 个工厂。选一个 id 再调用 factory_status。`,
      scope: 'index',
      workspace: call.workspace,
      stateDir: call.config.stateDir,
      factories: index,
      notes,
      nextAction: index.length === 0
        ? 'factory_plan 建立 staged 规划（不会创建任何子会话）。'
        : '把要看的工厂 id 传给 factory_status。',
    }
  }

  const [artifacts, feed, inboxKeys] = await Promise.all([
    call.store.listArtifacts(state.id),
    call.store.readAllMessages(state.id, { limit: feedLimit }),
    call.store.inboxKeys(state.id),
  ])
  const unread: UnreadRow[] = []
  for (const key of inboxKeys) {
    const messages = await call.store.listUnread(state.id, key)
    if (messages.length > 0) unread.push({ key, unread: messages.length })
  }

  const dispatchable = selectDispatchStage(state)
  const dodRow = state.dod.length === 0 ? undefined : summarizeDodStates(state.dod, state.securityTriggered)
  const dodItemRows = state.dod.length === 0 ? undefined : dodStateRows(state.dod, state.securityTriggered)

  // Read-only executor audit: it only projects the durable record plus the liveness
  // probe (see `explainStaleMembers`), and it is computed before `nextAction` so the
  // advice can mention a stale roster instead of dismissing it as "a busy member".
  const executorAudit = explainStaleMembers(call, state)
  if (executorAudit.stale.length > 0) {
    notes.push(
      `成员状态已过期（执行者不在场）：${executorAudit.stale.map((row) => `${roleTitle(row.role)} ${row.status}`).join('、')}`
        + ' —— factory_dispatch 会收敛为 idle 并按 stranded 恢复重新派发；本次 factory_status 只读，未改任何状态。',
    )
  }
  if (executorAudit.uncertain.length > 0) {
    notes.push(
      `成员执行者待确认：${executorAudit.uncertain.map((row) => roleTitle(row.role)).join('、')}`
        + ' —— 无法判定执行者是否在场，不要据此判定工厂卡死。',
    )
  }

  return {
    summary:
      `工厂 ${state.id}（${state.name}）phase=${state.phase} 任务类型=${state.taskType} 流水线=${state.pipeline}；`
      + `阶段 ${state.stages.filter((stage) => stage.status === 'passed').length}/${state.stages.length} passed`
      + `（当前 ${dispatchable?.rec.id ?? '无'}）；成员 ${state.members.length}；DoD ${dodRow === undefined ? '未跑' : `${dodRow.passed}/${dodRow.total}`}。`,
    scope: 'factory',
    workspace: call.workspace,
    stateDir: call.config.stateDir,
    // A bare `factory_status` (no factoryId, no sessionId) is documented as "list
    // the workspace index, falling back to this session's own factory". The
    // fallback must not swallow the index: without it the caller cannot discover
    // any factory other than its own, and `factories` being optional meant the
    // omission was silent.
    ...(requestedId === undefined && requestedSession === undefined ? { factories: index } : {}),
    factoryId: state.id,
    name: state.name,
    phase: state.phase,
    taskType: state.taskType,
    pipeline: state.pipeline,
    ...(state.planReviewState === undefined ? {} : { planReviewState: state.planReviewState }),
    securityTriggered: state.securityTriggered,
    brief: state.brief,
    captainSessionId: state.captainSessionId,
    factoryFile: planPath(call, state.id),
    ...(state.deliveryPath === undefined ? {} : { deliveryPath: state.deliveryPath }),
    members: state.members.map(memberRow),
    stages: state.stages.map((stage) => statusStageRow(state, stage)),
    ...(dispatchable === undefined ? {} : { currentStage: dispatchable.rec.id }),
    ...(dodRow === undefined ? {} : { dod: dodRow }),
    ...(dodItemRows === undefined ? {} : { dodItems: dodItemRows }),
    artifacts,
    unread,
    feed: feed.map((message) => ({
      id: message.id,
      from: message.from,
      to: message.to,
      content: clip(message.content, 400),
      ts: message.ts,
      status: mailboxStatus(message),
      ...(message.kind === undefined ? {} : { kind: message.kind }),
      ...(message.stage === undefined ? {} : { stage: message.stage }),
    })),
    executorAudit,
    notes,
    nextAction: nextActionFor(state, executorAudit.stale),
  }
}

/**
 * The next thing the captain should do, derived from the durable record.
 *
 * "Next" is `selectDispatchStage` — the first stage that has not passed — not
 * `activeStage`: after a rejection nothing is `active` any more, and the honest
 * answer is therefore "rework/redispatch that stage", never "all stages passed".
 *
 * The mapping is **status-first on purpose**. A stage sitting in `gate` has already
 * been evaluated: `factory_dispatch` has nothing to dispatch there (its own planner
 * answers `wait`), so pointing at it walks the reader into a dead end — in a real
 * rehearsal exactly that happened ("dispatch returned wait → the factory looks
 * stuck"). Every stage status therefore maps to the one tool that can actually move
 * it, and the gate status is split again by its own verdict because a passed gate
 * and a failed one need different calls (`advance` vs a rejection round).
 *
 * @param state - the durable factory record.
 * @param staleMembers - read-only audit rows (see {@link explainStaleMembers}) to
 *   mention, so a stale roster is never explained away as "a working member".
 * @returns one imperative sentence for the model.
 */
function nextActionFor(state: FactoryState, staleMembers: readonly StaleMemberRow[] = []): string {
  if (state.phase === 'staged') {
    return state.planReviewState === 'awaiting_feedback'
      ? '等用户说明要改什么，然后用 factory_edit_plan 一次改完；改完重新等用户批准，再 factory_approve。'
      : '把 staged 计划呈现给用户并结束本轮；用户明确批准后才 factory_approve（要先调整计划就用 factory_edit_plan）。'
  }
  if (state.phase === 'halted') {
    return '工厂已暂停（halted）：需要继续时调用 factory_resume（必须写明原因），然后 factory_dispatch 重新派发。'
  }
  if (state.phase === 'delivered') {
    return '工厂已交付：把交付结果与工件路径报给用户；如需清理用 factory_delete（默认归档到 archive/）。'
  }
  if (state.phase === 'discarded') {
    return '工厂已归档/删除：新任务请重新 factory_plan（会得到新的 factoryId）。'
  }

  const next = selectDispatchStage(state)
  if (next === undefined) {
    return '所有阶段都已 passed：调用 factory_dod_check 跑 DoD 七条机器校验，全绿后 factory_deliver。'
  }
  const { rec, def } = next
  const stage = `阶段 ${rec.id}（${def.name}）`
  const exhausted =
    def.maxRounds > 0 && rec.round >= def.maxRounds
      ? `打回轮次已用尽（${rec.round}/${def.maxRounds}）：需要人工决定（放宽范围 / 手工修复 / 终止），不要再自动返工。`
      : ''
  const staleNote =
    staleMembers.length === 0
      ? ''
      : `注意：${staleMembers.map((row) => `${row.role}(${row.status})`).join('、')} 的执行者不在场、状态已过期`
        + '—— factory_dispatch 会把它收敛为 idle 并按 stranded 恢复重新派发；这不等于工厂卡死。'

  const base = ((): string => {
    switch (rec.status) {
      case 'gate': {
        if (rec.lastGate?.ok === false) {
          return `${stage} 的门禁记录是未通过、却停在 gate（人工或旧数据造成）：调用 factory_gate 重新裁决`
            + '—— 它会按 failGoto 回退、轮次 +1，并把整改清单写进责任角色邮箱。'
        }
        if (rec.lastGate === undefined) {
          return `${stage} 停在门禁但没有裁决记录：调用 factory_gate 用当前工件重新核验（不要在此时 factory_dispatch，门禁阶段没有派发项）。`
        }
        if (def.humanApproval === true) {
          return `${stage} 门禁已通过，且这是人工审批点（humanApproval）：把产出与门禁证据呈现给用户，`
            + '拿到明确确认后再调用 factory_gate 并传 humanConfirm=true 让它 advance —— 不要替用户拍板，也不要用 factory_dispatch（门禁阶段没有派发项，只会返回 wait）。'
        }
        return `${stage} 门禁已通过、正等裁决：调用 factory_gate 让它 advance（最后一个阶段则是 delivered）`
          + `—— 此刻不要用 factory_dispatch：门禁阶段没有派发项，它只会返回 wait，工厂并没有卡死。`
      }
      case 'active': {
        return `${stage} 进行中：等成员用 factory_report 回报（或 factory_block 上报），然后 factory_gate 裁决。`
          + '要确认派发状态就用 factory_status；成员已在工作或已有未完成派发时 factory_dispatch 返回 wait 属正常。'
      }
      case 'rejected': {
        return `${stage} 已打回（第 ${rec.round} 轮）：按整改清单让责任角色返工，用 factory_dispatch 重新派发`
          + '（它会把回退目标的成员按 stranded/返工规则唤醒）；返工后重新 factory_gate。'
      }
      case 'pending': {
        return `${stage} 尚未派发：调用 factory_dispatch 派发它（首次派发会创建该阶段所需的成员）。`
      }
      default: {
        return `${stage} 当前状态是 ${rec.status}：用 factory_status 复核，必要时 factory_dispatch 推进。`
      }
    }
  })()

  return [base, exhausted, staleNote].filter((part) => part !== '').join(' ')
}

/**
 * Explains roster rows whose recorded status nobody is executing — **read-only**.
 *
 * This is the `factory_status` half of the stranded story: `factory_dispatch`
 * repairs those rows, but the captain should not have to *dispatch* (which wakes
 * people) just to learn that a roster row is out of date. Nothing here writes:
 * the planner's own predicates are called without applying anything, and the
 * returned rows are a projection of the durable record plus the liveness probe.
 *
 * @param call - the resolved call context (store + plugin context for the probe).
 * @param state - the factory record just loaded.
 * @returns the two buckets described on {@link ExecutorAudit}.
 */
function explainStaleMembers(call: ToolCallContext, state: FactoryState): ExecutorAudit {
  if (state.phase !== 'running') {
    return {
      stale: [],
      uncertain: [],
      note: `工厂处于 ${state.phase}：不做搁浅解释（只有 running 的工厂才有正在执行的成员）。`,
    }
  }
  const inputs: SchedulerInputs = {
    state,
    attempts: ledgerFor(state),
    now: call.store.now(),
    ...schedulerProbes(call.plugin),
  }

  const stale = reconcileStrandedMembers(inputs).map((action): StaleMemberRow => ({
    role: action.role,
    status: action.from,
    sessionId: action.sessionId,
    ...(action.stageId === undefined ? {} : { stage: action.stageId }),
    reason: action.reason,
  }))
  const staleRoles = new Set(stale.map((row) => row.role))

  const uncertain: StaleMemberRow[] = []
  for (const member of state.members) {
    if (member.status !== 'working' && member.status !== 'rework') continue
    const role = canonicalRoleId(member.role)
    if (staleRoles.has(role)) continue
    const sessionId = member.sessionId ?? ''
    const verdict = memberExecutorVerdict(inputs, sessionId)
    if (verdict.state !== 'unknown') continue
    uncertain.push({
      role,
      status: member.status,
      sessionId,
      ...(member.currentStage === undefined ? {} : { stage: member.currentStage }),
      reason:
        sessionId === ''
          ? '成员没有会话 id，无法探测执行者：状态无法确认'
          : '本 composition 没有可用的 liveness 探针（探针无结果 ≠ 执行者不在场）：执行者是否在场无法确认',
    })
  }

  const note =
    stale.length === 0 && uncertain.length === 0
      ? '名册与执行者一致：没有状态过期的成员。'
      : `已过期 ${stale.length} 个（执行者不在场；factory_dispatch 会把状态收敛为 idle 并按 stranded 恢复重新派发）、`
        + `待确认 ${uncertain.length} 个。本字段是只读解释：factory_status 没有写盘、没有派发、没有唤醒任何人。`
  return { stale, uncertain, note }
}

async function findMemberFactoryForCall(
  call: ToolCallContext,
): Promise<{ readonly state: FactoryState; readonly member: MemberState } | undefined> {
  for (const summary of await call.store.list()) {
    const state = await call.store.load(summary.id)
    if (state === undefined) continue
    const member = state.members.find((candidate) => candidate.sessionId === call.callerId)
    if (member !== undefined) return { state, member }
  }
  return undefined
}

async function findCaptainFactoryForCall(call: ToolCallContext): Promise<FactoryState | undefined> {
  for (const summary of await call.store.list()) {
    if (summary.captainSessionId !== call.callerId) continue
    const state = await call.store.load(summary.id)
    if (state !== undefined) return state
  }
  return undefined
}

/* ---------------------------------------------------------------- message */

/** Arguments of {@link messageFactory}. */
export interface MessageFactoryInput {
  readonly factoryId: string
  readonly to: string
  readonly content: string
  readonly kind?: string
  readonly stage?: string
  readonly round?: number
  readonly deliver?: boolean
}

/** Result of {@link messageFactory}. */
export interface MessageFactoryResult {
  readonly summary: string
  readonly factoryId: string
  readonly messageId: string
  readonly from: string
  readonly to: string
  readonly kind: string
  readonly stage?: string
  readonly round?: number
  readonly delivered: boolean
  readonly mode?: string
  readonly via?: string
  readonly error?: string
  readonly nextAction: string
}

/**
 * Writes one mailbox message, optionally waking the recipient member.
 *
 * The mailbox line is the durable record; delivering it to a live member is the
 * accelerator. When delivery succeeds the line is stamped `deliveredAt` (the
 * store's `pending → delivered → read` tri-state), so the cockpit can show whether
 * the member actually received it.
 */
export async function messageFactory(call: ToolCallContext, input: MessageFactoryInput): Promise<MessageFactoryResult> {
  const factoryId = requireFactoryId(input.factoryId)
  const state = await loadFactory(call, factoryId)
  requireCaptainOf(call, state)
  const content = required(input.content, 'content（消息正文）')
  const rawTo = required(input.to, 'to（收件人：captain 或角色 id）')
  const to = rawTo === 'captain' ? 'captain' : canonicalRoleId(rawTo)
  if (to !== 'captain' && (!isRoleId(to) || to === 'router')) {
    throw new FactoryToolError(
      `code-factory: 收件人 ${JSON.stringify(rawTo)} 既不是 captain 也不是注册角色。可用角色: ${ROLE_IDS.filter((id) => id !== 'router').join('、')}。`,
    )
  }
  const kindRaw = optional(input.kind)
  if (kindRaw !== undefined && !isMessageKind(kindRaw)) {
    throw new FactoryToolError(`code-factory: 未知消息类型 ${JSON.stringify(kindRaw)}。可用: ${MESSAGE_KINDS.join('、')}。`)
  }
  const kind: MessageKind = kindRaw ?? 'system'
  const stage = optional(input.stage)
  const round = optionalCount(input.round)

  let delivered = false
  let mode: string | undefined
  let via: string | undefined
  let error: string | undefined
  const member = to === 'captain' ? undefined : findMember(state, to)
  if (to !== 'captain' && member === undefined) {
    error = `工厂 ${factoryId} 的编制里没有角色 ${to}：消息只写入邮箱，不会被任何成员读到。`
  } else if (member !== undefined && input.deliver !== false) {
    if (member.sessionId === undefined || member.sessionId === '') {
      error = `成员 ${to} 还没有会话 id（${member.spawnError ?? '尚未创建'}）：消息已写入邮箱，等它被创建后即可读到。`
    } else {
      const send = await sendToMember(call.plugin, call.caller, member, content, call.signal, {
        mode: 'queue',
        ...(stage === undefined ? {} : { stage }),
      })
      delivered = send.ok
      mode = send.mode
      via = send.via
      if (!send.ok) error = send.error
    }
  }

  const message = await postMail(call, factoryId, {
    id: randomUUID(),
    from: 'captain',
    to,
    content,
    kind,
    ...(stage === undefined ? {} : { stage }),
    ...(round === undefined ? {} : { round }),
    ...(delivered ? { deliveredAt: call.store.now() } : {}),
  })

  return {
    summary:
      `消息已写入 ${to} 的邮箱（${message.id}）`
      + (delivered
        ? `，并已投递给成员会话（${mode ?? 'queue'}${via === undefined ? '' : `/${via}`}）。`
        : to === 'captain'
          ? '（队长自己的审计频道）。'
          : '，但未能投递给成员。')
      + (error === undefined ? '' : ` ${error}`),
    factoryId,
    messageId: message.id,
    from: message.from,
    to: message.to,
    kind,
    ...(stage === undefined ? {} : { stage }),
    ...(round === undefined ? {} : { round }),
    delivered,
    ...(mode === undefined ? {} : { mode }),
    ...(via === undefined ? {} : { via }),
    ...(error === undefined ? {} : { error }),
    nextAction: '继续用 factory_status 看进度；给成员的下一条指令可以直接复用这次投递。',
  }
}

/* -------------------------------------------------------------------- DoD */

/** Arguments of {@link checkDod}. */
export interface DodCheckInput {
  readonly factoryId: string
  readonly minCommits?: number
}

/** Result of {@link checkDod}. */
export interface DodCheckResult {
  readonly summary: string
  readonly factoryId: string
  readonly ok: boolean
  readonly passed: number
  readonly total: number
  readonly failed: number
  readonly pending: number
  readonly skipped: number
  readonly securityTriggered: boolean
  readonly items: DodItemRow[]
  readonly commands: CommandRow[]
  readonly commits: number
  readonly tags: string[]
  readonly gitError?: string
  readonly refusedCommands: string[]
  readonly missing: string[]
  readonly notes: string[]
  readonly nextAction: string
}

/**
 * Runs the seven-item Definition-of-Done audit with real reads, real commands and
 * real git facts, then persists the verdicts into the factory record.
 */
export async function checkDod(call: ToolCallContext, input: DodCheckInput): Promise<DodCheckResult> {
  const factoryId = requireFactoryId(input.factoryId)
  const state = await loadFactory(call, factoryId)
  requireCaptainOf(call, state)

  const runner = gateRunnerFor(call, call.config.allowNodeFallback)
  const audit = await runner.runDod({
    securityTriggered: state.securityTriggered,
    pipeline: state.pipeline,
    ...(input.minCommits === undefined ? {} : { minCommits: input.minCommits }),
    signal: call.signal,
  })
  const rows = dodRows(audit.audit.results)

  const { value } = await mutateFactory(call, factoryId, (current) => {
    if (current.captainSessionId !== call.callerId) {
      throw new FactoryToolError(`code-factory: 只有队长能跑工厂 ${factoryId} 的 DoD 总验收。`)
    }
    current.dod = audit.audit.results.map((item) => ({
      id: item.id,
      label: item.label,
      ok: item.ok,
      status: item.status,
      evidence: item.evidence,
    }))
    return audit.audit.summary
  })

  await captainNote(
    call,
    factoryId,
    `[DoD 总验收] ${audit.detail}${value.missing.length > 0 ? `\n未达标: ${value.missing.join('；')}` : ''}`,
  )

  const refused = rows.filter((item) => item.needsExecution).map((item) => `#${item.id} ${item.label}`)
  const notes: string[] = []
  if (audit.skipped.length > 0) notes.push(`跳过 securityOnly 条目 ${audit.skipped.join('、')}（本工厂未触发安全路径）。`)
  if (audit.git.error !== undefined) notes.push(`git 事实采集失败: ${audit.git.error}`)
  if (refused.length > 0) notes.push(`仍有待执行条目 ${refused.length} 条（无执行器 / 命令被白名单拒绝）：不算通过。`)

  return {
    summary: `${audit.detail}${value.ok ? ' —— 七条全绿，可以 factory_deliver。' : ' —— 未达标，不能交付。'}`,
    factoryId,
    ok: value.ok,
    passed: value.passed,
    total: value.total,
    failed: value.failed,
    pending: value.pending,
    skipped: value.skipped,
    securityTriggered: state.securityTriggered,
    items: rows,
    commands: commandRows(audit.items.flatMap((item) => item.outcomes)),
    commits: audit.git.facts?.commits?.length ?? 0,
    tags: [...(audit.git.facts?.tags ?? [])],
    ...(audit.git.error === undefined ? {} : { gitError: audit.git.error }),
    refusedCommands: refused,
    missing: [...value.missing],
    notes,
    nextAction: value.ok
      ? '调用 factory_deliver（它会重跑 DoD 再交付）。'
      : `把未达标条目（${value.missing.slice(0, 5).join('；')}）交给对应角色返工，再重跑 factory_dod_check。`,
  }
}

/* ------------------------------------------------------------ halt/resume */

/** Arguments of {@link haltFactory}. */
export interface HaltFactoryInput {
  readonly factoryId: string
  readonly reason?: string
}

/** Result of {@link haltFactory}. */
export interface HaltFactoryResult {
  readonly summary: string
  readonly factoryId: string
  readonly phase: string
  readonly alreadyHalted: boolean
  readonly interrupted: string[]
  readonly failed: string[]
  readonly reason: string
  readonly nextAction: string
}

/** Stops the pipeline: interrupts every working member and parks the factory. */
export async function haltFactory(call: ToolCallContext, input: HaltFactoryInput): Promise<HaltFactoryResult> {
  const factoryId = requireFactoryId(input.factoryId)
  const head = await loadFactory(call, factoryId)
  requireCaptainOf(call, head)
  const reason = optional(input.reason) ?? '队长/用户要求暂停'

  if (head.phase === 'halted') {
    return {
      summary: `工厂 ${factoryId} 已经处于 halted（此前已暂停）——本次未重复中断成员（幂等）。`,
      factoryId,
      phase: head.phase,
      alreadyHalted: true,
      interrupted: [],
      failed: [],
      reason,
      nextAction: '需要继续时用 factory_resume（附原因）。',
    }
  }
  if (head.phase !== 'running' && head.phase !== 'staged') {
    throw new FactoryToolError(`code-factory: 工厂 ${factoryId} 处于 ${head.phase}，无需暂停。`)
  }

  const { value, state } = await mutateFactory(call, factoryId, (current) => {
    if (current.captainSessionId !== call.callerId) {
      throw new FactoryToolError(`code-factory: 只有队长能暂停工厂 ${factoryId}。`)
    }
    const interrupted: string[] = []
    const failed: string[] = []
    for (const member of current.members) {
      const sessionId = member.sessionId
      if (sessionId === undefined || sessionId === '') continue
      if (member.status !== 'working' && member.status !== 'rework') continue
      const result = interruptMember(call.plugin, call.caller, sessionId)
      if (result.ok) {
        interrupted.push(canonicalRoleId(member.role))
        transitionMember(member, 'idle', call.store.now())
      } else {
        failed.push(`${canonicalRoleId(member.role)}: ${result.error ?? '中断失败'}`)
      }
    }
    transitionPhase(current, 'halted', call.store.now())
    return { interrupted, failed }
  })

  await captainNote(call, factoryId, `[已暂停] ${reason}；中断成员: ${value.interrupted.join('、') || '（无工作成员）'}`)

  return {
    summary:
      `工厂 ${factoryId} 已暂停（halted）：中断 ${value.interrupted.length} 个成员`
      + (value.failed.length > 0 ? `，${value.failed.length} 个中断失败` : '')
      + '。磁盘状态保留，未回收任何成员会话。',
    factoryId,
    phase: state.phase,
    alreadyHalted: false,
    interrupted: value.interrupted,
    failed: value.failed,
    reason,
    nextAction: '说明暂停原因；恢复时用 factory_resume（必须写明原因），再 factory_dispatch 继续。',
  }
}

/** Arguments of {@link resumeFactory}. */
export interface ResumeFactoryInput {
  readonly factoryId: string
  readonly reason: string
}

/** Result of {@link resumeFactory}. */
export interface ResumeFactoryResult {
  readonly summary: string
  readonly factoryId: string
  readonly phase: string
  readonly alreadyRunning: boolean
  readonly reason: string
  readonly currentStage?: string
  readonly nextAction: string
}

/** Resumes a halted factory. Never dispatches by itself. */
export async function resumeFactory(call: ToolCallContext, input: ResumeFactoryInput): Promise<ResumeFactoryResult> {
  const factoryId = requireFactoryId(input.factoryId)
  const reason = required(input.reason, 'reason（恢复原因：用户在哪一轮明确要求继续）')
  const head = await loadFactory(call, factoryId)
  requireCaptainOf(call, head)

  if (head.phase === 'running') {
    const running = selectDispatchStage(head)
    return {
      summary: `工厂 ${factoryId} 已经在 running（幂等，未重复变更）。`,
      factoryId,
      phase: head.phase,
      alreadyRunning: true,
      reason,
      ...(running === undefined ? {} : { currentStage: running.rec.id }),
      nextAction: '用 factory_dispatch 继续推进。',
    }
  }
  if (head.phase !== 'halted') {
    throw new FactoryToolError(
      `code-factory: 只有 halted 的工厂需要恢复，工厂 ${factoryId} 当前是 ${head.phase}`
        + (head.phase === 'staged' ? '（staged 要走用户批准 → factory_approve）。' : '。'),
    )
  }

  const { state } = await mutateFactory(call, factoryId, (current) => {
    if (current.captainSessionId !== call.callerId) {
      throw new FactoryToolError(`code-factory: 只有队长能恢复工厂 ${factoryId}。`)
    }
    transitionPhase(current, 'running', call.store.now())
    return current.phase
  })

  await captainNote(call, factoryId, `[已恢复] ${reason}`)

  const stage = selectDispatchStage(state)
  return {
    summary: `工厂 ${factoryId} 已恢复为 running（原因: ${reason}）。`,
    factoryId,
    phase: state.phase,
    alreadyRunning: false,
    reason,
    ...(stage === undefined ? {} : { currentStage: stage.rec.id }),
    nextAction: '用 factory_dispatch 重新派发当前阶段（被打断的成员需要新的派发/返工单）。',
  }
}

/* --------------------------------------------------------------- deliver */

/** Arguments of {@link deliverFactory}. */
export interface DeliverFactoryInput {
  readonly factoryId: string
  readonly deliveryPath?: string
  readonly note?: string
  readonly minCommits?: number
}

/** Result of {@link deliverFactory}. */
export interface DeliverFactoryResult {
  readonly summary: string
  readonly factoryId: string
  readonly delivered: boolean
  readonly alreadyDelivered: boolean
  readonly phase: string
  readonly deliveryPath?: string
  readonly dodPassed: number
  readonly dodTotal: number
  readonly blocked: string[]
  readonly stagesPassed: boolean
  readonly items: DodItemRow[]
  readonly nextAction: string
}

/**
 * The delivery gate: stages all passed **and** the DoD audit green — re-verified
 * here, never trusted from an earlier run, because a delivered factory is a
 * promise the plugin makes to the user.
 */
export async function deliverFactory(call: ToolCallContext, input: DeliverFactoryInput): Promise<DeliverFactoryResult> {
  const factoryId = requireFactoryId(input.factoryId)
  const state = await loadFactory(call, factoryId)
  requireCaptainOf(call, state)
  const deliveryPath = optional(input.deliveryPath) ?? state.deliveryPath ?? 'DELIVERY.md'

  if (state.phase === 'delivered') {
    return {
      summary: `工厂 ${factoryId} 已经交付过（phase=delivered，交付物 ${state.deliveryPath ?? deliveryPath}）——幂等，未重复执行。`,
      factoryId,
      delivered: true,
      alreadyDelivered: true,
      phase: state.phase,
      deliveryPath: state.deliveryPath ?? deliveryPath,
      dodPassed: state.dod.filter((item) => dodStateStatus(item, state.securityTriggered) === 'passed').length,
      dodTotal: state.dod.length,
      blocked: [],
      stagesPassed: true,
      items: [],
      nextAction: '如需清理用 factory_delete（默认归档到 archive/）。',
    }
  }
  if (state.phase === 'staged') {
    throw new FactoryToolError(`code-factory: 工厂 ${factoryId} 还在 staged —— 先经用户批准（factory_approve）并跑完流水线。`)
  }
  if (state.phase === 'halted') {
    throw new FactoryToolError(`code-factory: 工厂 ${factoryId} 处于 halted —— 先 factory_resume 再交付。`)
  }

  const stagesNotPassed = state.stages.filter((stage) => stage.status !== 'passed')
  const runner = gateRunnerFor(call, call.config.allowNodeFallback)
  const audit = await runner.runDod({
    securityTriggered: state.securityTriggered,
    pipeline: state.pipeline,
    ...(input.minCommits === undefined ? {} : { minCommits: input.minCommits }),
    signal: call.signal,
  })
  const rows = dodRows(audit.audit.results)
  const blocked: string[] = []
  if (stagesNotPassed.length > 0) {
    blocked.push(`阶段未全部通过: ${stagesNotPassed.map((stage) => `${stage.id}(${stage.status})`).join('、')}`)
  }
  if (!audit.audit.summary.ok) {
    blocked.push(`DoD 未全绿: ${audit.audit.summary.missing.join('；') || '存在未达标/待执行条目'}`)
  }

  const note = optional(input.note)
  const { state: saved } = await mutateFactory(call, factoryId, (current) => {
    if (current.captainSessionId !== call.callerId) {
      throw new FactoryToolError(`code-factory: 只有队长能交付工厂 ${factoryId}。`)
    }
    current.dod = audit.audit.results.map((item) => ({
      id: item.id,
      label: item.label,
      ok: item.ok,
      status: item.status,
      evidence: item.evidence,
    }))
    if (blocked.length === 0) {
      transitionPhase(current, 'delivered', call.store.now())
      current.deliveryPath = deliveryPath
    }
    return current.phase
  })

  await captainNote(
    call,
    factoryId,
    `[交付] ${blocked.length === 0 ? `成功，交付物 ${deliveryPath}` : `被拦下: ${blocked.join(' / ')}`}`
      + (note === undefined ? '' : `\n队长说明: ${note}`),
  )

  return {
    summary:
      blocked.length === 0
        ? `工厂 ${factoryId} 已交付：DoD ${audit.audit.summary.passed}/${audit.audit.summary.total} 通过，交付物 ${deliveryPath}，phase=delivered。`
        : `工厂 ${factoryId} 不能交付：${blocked.join(' / ')}。`,
    factoryId,
    delivered: blocked.length === 0,
    alreadyDelivered: false,
    phase: saved.phase,
    ...(blocked.length === 0 ? { deliveryPath } : {}),
    dodPassed: audit.audit.summary.passed,
    dodTotal: audit.audit.summary.total,
    blocked,
    stagesPassed: stagesNotPassed.length === 0,
    items: rows,
    nextAction:
      blocked.length === 0
        ? '把交付结果与工件路径报给用户；如需清理用 factory_delete（默认归档）。'
        : '把 blocked 里的每一条交给对应角色返工（factory_message / factory_gate 的打回单），修好后重新 factory_dod_check。',
  }
}

/* ---------------------------------------------------------------- delete */

/** Arguments of {@link deleteFactory}. */
export interface DeleteFactoryInput {
  readonly factoryId: string
  readonly mode?: string
  readonly confirm?: boolean
}

/** Result of {@link deleteFactory}. */
export interface DeleteFactoryResult {
  readonly summary: string
  readonly factoryId: string
  readonly mode: string
  readonly archived: boolean
  readonly removed: boolean
  readonly drained: string[]
  readonly drainErrors: string[]
  readonly path?: string
  readonly nextAction: string
}

/**
 * Ends a factory: interrupts and releases every member, marks the record
 * `discarded`, then archives (default) or destroys the directory.
 *
 * Archiving is the default because a hard delete loses the audit trail of a
 * pipeline that may have produced real artifacts; `mode: 'destroy'` requires an
 * explicit `confirm: true`.
 */
export async function deleteFactory(call: ToolCallContext, input: DeleteFactoryInput): Promise<DeleteFactoryResult> {
  const factoryId = requireFactoryId(input.factoryId)
  const state = await loadFactory(call, factoryId)
  requireCaptainOf(call, state)
  const modeRaw = optional(input.mode) ?? 'archive'
  if (modeRaw !== 'archive' && modeRaw !== 'destroy') {
    throw new FactoryToolError('code-factory: mode 只能是 archive（默认，移到 archive/）或 destroy（真删除，需要 confirm=true）。')
  }
  if (modeRaw === 'destroy' && input.confirm !== true) {
    throw new FactoryToolError(
      `code-factory: 真删除工厂 ${factoryId} 需要显式确认 —— 请传 confirm=true。`
        + ' 默认的 archive 保留完整记录（factory.json + inbox + artifacts），推荐用它。',
    )
  }

  const { value } = await mutateFactory(call, factoryId, async (current) => {
    if (current.captainSessionId !== call.callerId) {
      throw new FactoryToolError(`code-factory: 只有队长能结束工厂 ${factoryId}。`)
    }
    transitionPhase(current, 'discarded', call.store.now())
    const errors: string[] = []
    const sessionIds: string[] = []
    for (const member of current.members) {
      const sessionId = member.sessionId
      if (sessionId === undefined || sessionId === '') continue
      sessionIds.push(sessionId)
      const result = interruptMember(call.plugin, call.caller, sessionId)
      if (!result.ok) errors.push(`${canonicalRoleId(member.role)}: ${result.error ?? '中断失败'}`)
    }
    let drained: string[] = []
    if (sessionIds.length > 0) {
      const drain = await drainMembers(call.plugin, call.caller, sessionIds)
      if (drain.ok) {
        drained = sessionIds
        for (const member of current.members) {
          if (member.sessionId !== undefined && sessionIds.includes(member.sessionId)) {
            transitionMember(member, 'removed', call.store.now())
          }
        }
      } else {
        errors.push(drain.error ?? '回收成员失败')
      }
    }
    return { drained, errors }
  })

  let archived = false
  let removed = false
  let where: string | undefined
  if (modeRaw === 'archive') {
    const result = await call.store.archive(factoryId)
    archived = true
    where = result.to
  } else {
    removed = await call.store.remove(factoryId)
  }

  return {
    summary:
      `工厂 ${factoryId} 已结束（phase=discarded，mode=${modeRaw}）：回收成员 ${value.drained.length} 个`
      + (value.errors.length > 0 ? `，${value.errors.length} 个失败` : '')
      + (archived ? `，已归档到 ${where}` : removed ? '，目录已删除' : '，目录不存在')
      + '。',
    factoryId,
    mode: modeRaw,
    archived,
    removed,
    drained: value.drained,
    drainErrors: value.errors,
    ...(where === undefined ? {} : { path: where }),
    nextAction: '需要新任务时重新 factory_plan（会得到新的 factoryId）。',
  }
}

/* --------------------------------------------------------- member actions */

/** Arguments of {@link reportFromMember}. */
export interface MemberReportInput {
  readonly factoryId?: string
  readonly status: string
  readonly summary: string
  readonly stage?: string
  readonly artifacts?: string[]
  readonly commands?: string[]
  readonly next?: string
}

/** Result of {@link reportFromMember}. */
export interface MemberReportResult {
  readonly summary: string
  readonly factoryId: string
  readonly role: string
  readonly status: string
  readonly stage: string
  readonly settledAttempts: number
  readonly artifactsRegistered: string[]
  readonly artifactRejected: string[]
  readonly messageId: string
  readonly captainNotified: boolean
  readonly nextAction: string
}

/** Resolves the member's own factory + roster row. */
async function resolveMemberFactory(
  call: ToolCallContext,
  factoryIdInput: unknown,
): Promise<{ readonly state: FactoryState; readonly role: string; readonly stage?: string }> {
  const explicit = optional(factoryIdInput)
  if (explicit !== undefined) {
    const state = await loadFactory(call, requireFactoryId(explicit))
    const member = state.members.find((candidate) => candidate.sessionId === call.callerId)
    if (member === undefined) {
      throw new FactoryToolError(
        `code-factory: 当前会话 ${call.callerId} 不是工厂 ${state.id} 的成员 —— 成员工具只能操作自己所属的工厂。`,
      )
    }
    return {
      state,
      role: canonicalRoleId(member.role),
      ...(member.currentStage === undefined ? {} : { stage: member.currentStage }),
    }
  }
  for (const summary of await call.store.list()) {
    const state = await call.store.load(summary.id)
    if (state === undefined) continue
    const member = state.members.find((candidate) => candidate.sessionId === call.callerId)
    if (member === undefined) continue
    return {
      state,
      role: canonicalRoleId(member.role),
      ...(member.currentStage === undefined ? {} : { stage: member.currentStage }),
    }
  }
  throw new FactoryToolError(
    'code-factory: 当前会话不是任何工厂的成员 —— 成员工具（factory_report / factory_inbox / factory_block）只供成员使用；'
      + '队长请用 factory_status / factory_gate / factory_message。',
  )
}

/**
 * One member's work report: the durable hand-off back to the captain.
 *
 * It writes the member's status into the roster (so the scheduler stops treating
 * the attempt as outstanding), registers the artifacts the report names (the
 * artifact registry is the only hand-off surface between stages) and appends a
 * `report` message to the captain's mailbox. It never adjudicates anything: the
 * gate decides.
 */
export async function reportFromMember(call: ToolCallContext, input: MemberReportInput): Promise<MemberReportResult> {
  const statusRaw = required(input.status, 'status（working / done / blocked / note）')
  if (!['working', 'done', 'blocked', 'note'].includes(statusRaw)) {
    throw new FactoryToolError(`code-factory: status 只能是 working / done / blocked / note，收到 ${JSON.stringify(statusRaw)}。`)
  }
  const summaryText = required(input.summary, 'summary（本次工作的一句话结论）')
  const resolved = await resolveMemberFactory(call, input.factoryId)
  const factoryId = resolved.state.id
  const requestedStageRaw = optional(input.stage)
  const stageId = requestedStageRaw !== undefined
    ? resolveReportedStage(resolved.state, requestedStageRaw)
    : artifactStageId(resolved.state, resolved.stage)
  const artifacts = (input.artifacts ?? []).map((item) => String(item).trim()).filter((item) => item !== '')
  const commands = (input.commands ?? []).map((item) => String(item).trim()).filter((item) => item !== '')
  const next = optional(input.next)

  const { value } = await mutateFactory(call, factoryId, (state) => {
    const member = state.members.find((candidate) => candidate.sessionId === call.callerId)
    if (member === undefined) {
      throw new FactoryToolError(
        `code-factory: 会话 ${call.callerId} 已不在工厂 ${factoryId} 的编制里（可能被回收）——请把结论交给队长上报。`,
      )
    }
    const now = call.store.now()
    if (statusRaw === 'done') {
      transitionMember(member, 'done', now)
      member.currentStage = stageId
      parkStageAtGate(state, stageId, now)
    } else if (statusRaw === 'blocked') {
      transitionMember(member, 'blocked', now)
      member.currentStage = stageId
    } else if (statusRaw === 'working') {
      transitionMember(member, 'working', now)
      member.currentStage = stageId
      member.startedAt = member.startedAt ?? now
    }
    const role = canonicalRoleId(member.role)
    const settled = settleAttempts(state, role, stageId, call.store.now())
    return { role, memberStatus: member.status, settled }
  })

  const registered: string[] = []
  const rejected: string[] = []
  for (const path of artifacts) {
    try {
      await call.store.registerArtifact(factoryId, { path, by: value.role, stage: stageId }, { lock: true })
      registered.push(path)
    } catch (error) {
      rejected.push(`${path}（${error instanceof Error ? error.message : String(error)}）`)
    }
  }

  const body = [
    `【成员回报 · ${roleTitle(value.role)}】状态: ${statusRaw}`,
    `阶段: ${stageId}`,
    `结论: ${summaryText}`,
    artifacts.length > 0 ? `工件: ${artifacts.join('、')}` : '',
    commands.length > 0 ? `命令: ${commands.map((command) => `\`${command}\``).join('、')}` : '',
    next === undefined ? '' : `下一步需求: ${next}`,
  ]
    .filter((line) => line !== '')
    .join('\n')
  const message = await postMail(call, factoryId, {
    id: randomUUID(),
    from: value.role,
    to: 'captain',
    content: body,
    kind: statusRaw === 'blocked' ? 'blocked' : statusRaw === 'done' ? 'report' : 'handoff',
    stage: stageId,
  })

  return {
    summary:
      `${roleTitle(value.role)} 已回报「${statusRaw}」（阶段 ${stageId}）：${summaryText}`
      + (registered.length > 0 ? `；登记工件 ${registered.length} 个` : '')
      + (rejected.length > 0 ? `；${rejected.length} 个工件路径被拒绝` : '')
      + '。队长会据此裁决门禁。',
    factoryId,
    role: value.role,
    status: value.memberStatus,
    stage: stageId,
    settledAttempts: value.settled,
    artifactsRegistered: registered,
    artifactRejected: rejected,
    messageId: message.id,
    captainNotified: true,
    nextAction:
      statusRaw === 'done'
        ? '停下等队长裁决门禁；不要自行宣布通过，也不要自行进入下一个阶段。'
        : statusRaw === 'blocked'
          ? '等队长/用户给出判断；不要绕过门禁或扩大工件边界。'
          : '继续当前阶段的工作，完成后用 status=done 再回报一次。',
  }
}

/** Arguments of {@link readMemberInbox}. */
export interface MemberInboxInput {
  readonly factoryId?: string
  readonly limit?: number
  readonly includeRead?: boolean
  readonly markRead?: boolean
}

/** One inbox row. */
export interface InboxRow {
  readonly id: string
  readonly from: string
  readonly content: string
  readonly ts: number
  readonly status: string
  readonly kind?: string
  readonly stage?: string
}

/** Result of {@link readMemberInbox}. */
export interface MemberInboxResult {
  readonly summary: string
  readonly factoryId: string
  readonly role: string
  readonly messages: InboxRow[]
  readonly markedRead: number
  readonly remainingUnread: number
  readonly nextAction: string
}

/** Reads the member's own mailbox and (by default) marks it consumed. */
export async function readMemberInbox(call: ToolCallContext, input: MemberInboxInput): Promise<MemberInboxResult> {
  const resolved = await resolveMemberFactory(call, input.factoryId)
  const factoryId = resolved.state.id
  const role = resolved.role
  const limit = optionalCount(input.limit, 1) ?? 20
  const includeRead = input.includeRead === true

  const consumed = await call.store.consumeMailbox(factoryId, role, {
    read: {
      ...(includeRead ? {} : { unreadOnly: true }),
      limit,
    },
    markRead: input.markRead !== false,
  })
  const messages = consumed.messages
  const markedRead = consumed.markedRead
  const remaining = consumed.remainingUnread

  return {
    summary:
      `${roleTitle(role)} 的收件箱: 返回 ${messages.length} 条${includeRead ? '' : '（未读）'}`
      + (markedRead > 0 ? `，已标记已读 ${markedRead} 条` : '')
      + `，剩余未读 ${remaining} 条。`,
    factoryId,
    role,
    messages: messages.map((message) => ({
      id: message.id,
      from: message.from,
      content: clip(message.content, 1_200),
      ts: message.ts,
      status: mailboxStatus(message),
      ...(message.kind === undefined ? {} : { kind: message.kind }),
      ...(message.stage === undefined ? {} : { stage: message.stage }),
    })),
    markedRead,
    remainingUnread: remaining,
    nextAction:
      messages.length === 0
        ? '没有新指令：继续当前阶段的工件，完成后用 factory_report（status=done）回报。'
        : '按最新一条派发/打回单执行；不确定就 factory_report 说明现状，或 factory_block 上报。',
  }
}

/** Arguments of {@link blockFromMember}. */
export interface MemberBlockInput {
  readonly reason: string
  readonly factoryId?: string
  readonly stage?: string
  readonly need?: string
}

/** Result of {@link blockFromMember}. */
export interface MemberBlockResult {
  readonly summary: string
  readonly factoryId: string
  readonly role: string
  readonly stage: string
  readonly blocked: boolean
  readonly messageId: string
  readonly need?: string
  readonly nextAction: string
}

/** Marks the member blocked and escalates to the captain. */
export async function blockFromMember(call: ToolCallContext, input: MemberBlockInput): Promise<MemberBlockResult> {
  const reason = required(input.reason, 'reason（卡住的具体原因：缺什么、被什么挡住）')
  const resolved = await resolveMemberFactory(call, input.factoryId)
  const factoryId = resolved.state.id
  const requestedStageRaw = optional(input.stage)
  const stageId = requestedStageRaw !== undefined
    ? resolveReportedStage(resolved.state, requestedStageRaw)
    : artifactStageId(resolved.state, resolved.stage)
  const need = optional(input.need)

  const { value } = await mutateFactory(call, factoryId, (state) => {
    const member = state.members.find((candidate) => candidate.sessionId === call.callerId)
    if (member === undefined) {
      throw new FactoryToolError(`code-factory: 会话 ${call.callerId} 已不在工厂 ${factoryId} 的编制里。`)
    }
    transitionMember(member, 'blocked', call.store.now())
    member.currentStage = stageId
    const role = canonicalRoleId(member.role)
    settleAttempts(state, role, stageId, call.store.now())
    return role
  })

  const message = await postMail(call, factoryId, {
    id: randomUUID(),
    from: value,
    to: 'captain',
    content: [
      `【成员阻塞 · ${roleTitle(value)}】阶段 ${stageId}`,
      `原因: ${reason}`,
      need === undefined ? '' : `需要: ${need}`,
    ]
      .filter((line) => line !== '')
      .join('\n'),
    kind: 'blocked',
    stage: stageId,
  })

  return {
    summary: `${roleTitle(value)} 已上报 BLOCKED（阶段 ${stageId}）：${reason}。队长/用户裁决前请停止推进。`,
    factoryId,
    role: value,
    stage: stageId,
    blocked: true,
    messageId: message.id,
    ...(need === undefined ? {} : { need }),
    nextAction: '停下等待队长回复（用 factory_inbox 查收指令）；不要自行绕过门禁、改工件边界或伪造证据。',
  }
}
