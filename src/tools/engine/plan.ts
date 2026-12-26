/**
 * engine/plan.ts — factory_plan / factory_edit_plan.
 *
 * The staged half of the two-phase protocol: routing a brief to a task type,
 * deciding the roster under the cap and the team floor, projecting the
 * pipeline, and writing (or amending) a plan without waking any member.
 *
 * Moved here verbatim from the former single-file `src/tools/engine.ts`
 * (engineering review finding M5). Only this header, the imports and the
 * `export` keywords on cross-module helpers are new — no body was edited.
 *
 * @module dsh-code-factory/tools/engine/plan
 */

import { randomUUID } from 'node:crypto'
import type { StageDef, PipelineId, FactoryState, SecuritySignalSource, PlanRevision } from '../../shared/types.js'
import { getPipeline, getStage, stageIndex } from '../../domain/pipeline.js'
import { DEFAULT_DEV_ROLE, normaliseRoster, sanitizeCap, teamFloor, trimToCap, assembleTeam, requiredRolesFor, securitySignal } from '../../domain/router.js'
import { EXTRA_ROLES, ROLE_IDS, canonicalRoleId, isRoleId, SECURITY_ROLE_ID, TRIAD_BASE_ROLES, isDevRoleId, roleTitle } from '../../domain/roles.js'
import { TASK_TYPE_IDS, getTaskType } from '../../domain/task-types.js'
import { FactoryToolError, loadFactory, mutateFactory, readEvolutionLessons, requireCaptainOf, requireFactoryId } from '../context.js'
import type { ToolCallContext } from '../context.js'
import { transitionMember, transitionPhase, transitionStage } from '../../store/state.js'

import { evolutionStats } from '../../store/evolution.js'
import { reusePlanNote } from '../../domain/reuse.js'
import { searchReuse } from './reuse.js'
import { optional, required, roleRow, freshStageRecords, freshMemberRecords, planPath, captainNote, postMail } from './plumbing.js'
import type { PlanRoleRow } from './plumbing.js'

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
/* ------------------------------------------------------------- roster rules */

/** Why the roster looks the way it does. */
interface RosterDecision {
  readonly taskType: string
  readonly pipeline: PipelineId
  readonly team: string[]
  readonly securityTriggered: boolean
  /** The words that put this factory on the security path, and where they came from (H4). */
  readonly securityHits: readonly string[]
  readonly securitySource: SecuritySignalSource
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

  const signal = securitySignal(brief)
  const securityTriggered = routed.securityTriggered || signal.triggered
  const shaped = shapeRoster(seed, securityTriggered, cap, requiredRolesFor(taskType, securityTriggered))
  reasons.push(...shaped.notes)
  reasons.push(`最终编制 ${shaped.team.length} 人 / 上限 ${cap} → 流水线 ${pipeline}`)

  return {
    taskType,
    pipeline,
    team: shaped.team,
    securityTriggered,
    // The words and their origin travel with the decision so the record can
    // explain *why* it is on the security path — and so a later document can be
    // recognised as adding to them rather than replacing them (H4).
    securityHits: [...signal.hits],
    securitySource: signal.source,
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
  /** Privacy factory: no reuse/evolution read or write-back. */
  readonly privacy?: boolean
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
  readonly privacy: boolean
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
    privacy: state.privacy === true,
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
/**
 * One planning note about the workspace's accumulated lessons.
 *
 * The plan is where the user decides whether to spend the effort; telling them
 * "this workspace already recorded N mistakes of this kind" at that point is the
 * cheapest possible moment to avoid repeating them. The ledger is only read —
 * planning must never write lessons.
 */
async function evolutionPlanNotes(call: ToolCallContext): Promise<string[]> {
  const lessons = await readEvolutionLessons(call)
  if (lessons.length === 0) return []
  const stats = evolutionStats(lessons)
  return [
    `进化库: 本工作区已有 ${stats.total} 条历史教训（其中 ${stats.recurring} 条反复出现、`
      + `${stats.resolved} 条已解决）；批准后成员简报与返工单会自动带上本角色的历史教训。`,
  ]
}

/**
 * One planning note about cross-project assets the reuse library already holds.
 *
 * The library is global (not tied to this workspace), and the search is
 * read-only: planning may suggest, but never copy or claim an asset. Every
 * failure is silent-by-design (`searchReuse` returns `[]`), because a missing
 * library must not block the plan the user is waiting for.
 *
 * @param call - the resolved tool call (workspace/config).
 * @param brief - the user's original brief (search query).
 * @param taskType - routed task family (exact match bonus).
 * @returns zero or one note, already user-facing.
 */
async function reusePlanNotes(call: ToolCallContext, brief: string, taskType: string): Promise<string[]> {
  const matches = await searchReuse(call, { query: brief, taskType, limit: 3 })
  const note = reusePlanNote(matches)
  return note === undefined ? [] : [note]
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
 * `awaiting_review`) and **nothing else** — no `startActivation`, no delivery.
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
  const privacy = input.privacy === true
  const notes: string[] = []
  if (privacy) {
    notes.push('隐私工厂：不读取/写入跨项目复用库，也不写入工作区进化教训库（PROJECT_MEMORY.md 仍可人工维护并被注入）。')
  } else {
    notes.push(...(await evolutionPlanNotes(call)))
    // Global reuse library: suggest already-delivered cross-project assets. This
    // is read-only and failure-tolerant — a missing/broken library never blocks
    // planning (and never copies a file into the workspace by itself).
    notes.push(...(await reusePlanNotes(call, brief, decision.taskType)))
  }
  if (existing !== undefined && (existing.privacy === true) === privacy) {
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
    ...(decision.securityHits === undefined ? {} : { securityHits: [...decision.securityHits] }),
    ...(decision.securitySource === undefined ? {} : { securitySource: decision.securitySource }),
    ...(privacy ? { privacy: true } : {}),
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
  /** Staged-only: privacy factory (no reuse/evolution read or write-back). */
  readonly privacy?: boolean
  /** Running revision: required reason for the audit trail. */
  readonly reason?: string
  /** Running revision: first unfinished stage to reset (suffix re-run; passed stages preserved). */
  readonly fromStage?: string
  /** Running revision: park the factory in halted and require explicit user resume. */
  readonly requireApproval?: boolean
}
/** Result of {@link editFactoryPlan}. */
export interface EditPlanResult extends PlanFactoryResult {
  readonly changedFields: string[]
  readonly editedAt: number
  /** Present only on a running/halted plan revision. */
  readonly revision?: number
  readonly fromStage?: string
  readonly resetStages?: string[]
  readonly preservedPassed?: string[]
  readonly approvalRequired?: boolean
}
/**
 * Running/halted revision path: update the durable brief and optionally reset a
 * suffix of unfinished stages for rework. Passed stages before the suffix are
 * never reopened; a passed stage after the suffix would be inconsistent and is
 * refused. At least one choice (brief / fromStage / requireApproval) is needed.
 */
async function reviseRunningPlan(
  call: ToolCallContext,
  loaded: FactoryState,
  input: EditPlanInput,
): Promise<EditPlanResult> {
  if (input.name !== undefined || input.taskType !== undefined || input.members !== undefined || input.maxMembers !== undefined || input.privacy !== undefined) {
    throw new FactoryToolError(
      'code-factory: 运行中计划修订只能改 brief / fromStage / requireApproval；name、taskType、编制、上限与隐私模式已冻结（要改这些请新建工厂）。',
    )
  }
  const factoryId = loaded.id
  const { value: info, state: revised } = await mutateFactory(call, factoryId, async (current) => {
    if (current.captainSessionId !== call.callerId) {
      throw new FactoryToolError(`code-factory: 只有队长能修订工厂 ${factoryId} 的计划。`)
    }
    if (current.phase !== 'running' && current.phase !== 'halted') {
      throw new FactoryToolError(`code-factory: 工厂 ${factoryId} 处于 ${current.phase}，运行中修订只适用于 running / halted。`)
    }
    const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
    if (reason === '') {
      throw new FactoryToolError('code-factory: 运行中修订必须提供 reason（写入修订审计，说明为什么改/谁要求）。')
    }
    const hasBrief = input.brief !== undefined
    const nextBrief = hasBrief ? String(input.brief).trim() : current.brief
    if (hasBrief && nextBrief === '') {
      throw new FactoryToolError('code-factory: brief 不能改为空；不改需求就省略 brief。')
    }
    const fromRaw = typeof input.fromStage === 'string' ? input.fromStage.trim() : undefined
    const fromStageId = fromRaw === undefined || fromRaw === '' ? undefined : fromRaw
    const approvalRequired = input.requireApproval === true
    if (!hasBrief && fromStageId === undefined && !approvalRequired) {
      throw new FactoryToolError('code-factory: 运行中修订至少给出 brief（新需求）、fromStage（从某阶段起重跑）或 requireApproval 之一。')
    }

    const stages = current.stages
    const firstUnfinished = stages.findIndex((stage) => stage.status !== 'passed')
    let fromIdx: number | undefined
    if (fromStageId !== undefined) {
      if (getStage(current.pipeline, fromStageId) === undefined) {
        throw new FactoryToolError(`code-factory: 流水线 ${current.pipeline} 没有阶段 ${fromStageId}。`)
      }
      fromIdx = stageIndex(current.pipeline, fromStageId)
      if (fromIdx < 0) throw new FactoryToolError(`code-factory: 无法定位阶段 ${fromStageId}。`)
      if (stages.slice(fromIdx).some((stage) => stage.status === 'passed')) {
        throw new FactoryToolError(
          'code-factory: fromStage 及其之后存在已通过（passed）阶段；修订只保护并保留 passed 阶段，不能回退已验收内容。',
        )
      }
      if (firstUnfinished >= 0 && fromIdx < firstUnfinished) {
        throw new FactoryToolError(
          'code-factory: fromStage 位于已通过阶段之前；已通过阶段受保护，修订只能从当前或未来未完成阶段开始。',
        )
      }
      const workers = current.members.filter((member) => member.status === 'working' || member.status === 'rework')
      if (workers.length > 0) {
        throw new FactoryToolError(
          `code-factory: 有成员正在工作/返修（${workers.map((member) => member.role).join('、')}），`
            + '先等它们回报或 factory_halt（stop）后再修订重置阶段，避免旧尝试写入新计划。',
        )
      }
    }

    const now = call.store.now()
    const preservedPassed = stages
      .filter((stage, index) => stage.status === 'passed' && (fromIdx === undefined || index < fromIdx))
      .map((stage) => stage.id)
    const resetStages: string[] = []
    if (fromIdx !== undefined) {
      for (const rec of current.stages.slice(fromIdx)) {
        if (rec.status === 'passed') continue
        resetStages.push(rec.id)
        if (rec.status === 'gate') transitionStage(rec, 'active', now)
        if (rec.status !== 'pending') transitionStage(rec, 'pending', now)
        rec.round = 0
        rec.lastGate = undefined
      }
      for (const attempt of current.dispatchAttempts ?? []) {
        if (attempt.settledAt === undefined && resetStages.includes(attempt.stageId)) {
          Object.assign(attempt, { settledAt: now })
        }
      }
      for (const member of current.members) {
        if (member.currentStage !== undefined && resetStages.includes(member.currentStage)) {
          if (member.status === 'done' || member.status === 'blocked' || member.status === 'error') {
            try { transitionMember(member, 'idle', now) } catch { /* best-effort normalization */ }
          }
        }
      }
    }
    const revision = (current.revisions?.length ?? 0) + 1
    const changedFields: string[] = []
    if (hasBrief) changedFields.push('brief')
    if (fromIdx !== undefined) changedFields.push('stages')
    if (approvalRequired) changedFields.push('approval')
    const record: PlanRevision = {
      revision,
      at: now,
      reason,
      briefChanged: hasBrief,
      ...(fromStageId === undefined ? {} : { fromStage: fromStageId }),
      resetStages,
      preservedPassed,
      approvalRequired,
    }
    Object.assign(current, {
      brief: nextBrief,
      revisions: [...(current.revisions ?? []), record].slice(-50),
    })
    if (approvalRequired && current.phase === 'running') transitionPhase(current, 'halted', now)
    return { revision, at: now, reason, briefChanged: hasBrief, ...(fromStageId === undefined ? {} : { fromStage: fromStageId }), resetStages, preservedPassed, approvalRequired, changedFields, brief: nextBrief }
  })

  const mailText = [
    `【计划修订 · r${info.revision}】`,
    `原因: ${info.reason}`,
    `改动字段: ${info.changedFields.join('、')}`,
    info.briefChanged ? `新的需求 brief（以此为准）: ${info.brief}` : '',
    info.fromStage === undefined
      ? ''
      : `重置阶段（从 ${info.fromStage} 起重新执行）: ${info.resetStages.join('、') || '（无）'}；保留已通过阶段: ${info.preservedPassed.join('、') || '（无）'}`,
    info.approvalRequired ? '队长已标记本修订需要用户重新确认；恢复前请等待用户明确批准。' : '',
  ].filter((line) => line !== '').join('\n')
  let notified = 0
  for (const member of revised.members) {
    if (typeof member.sessionId !== 'string' || member.sessionId === '') continue
    try {
      await postMail(call, factoryId, {
        id: randomUUID(),
        from: 'captain',
        to: member.role,
        content: mailText,
        kind: 'system',
        ...(info.fromStage === undefined ? {} : { stage: info.fromStage }),
      })
      notified += 1
    } catch {
      /* the durable revision and captain note are already saved; mail is best-effort */
    }
  }
  await captainNote(
    call,
    factoryId,
    `[运行中计划修订 r${info.revision}] 原因: ${info.reason}\n改动字段: ${info.changedFields.join('、')}\n`
      + `保留 passed: ${info.preservedPassed.join('、') || '（无）'}；重置: ${info.resetStages.join('、') || '（无）'}；`
      + `需要重新批准: ${info.approvalRequired ? '是' : '否'}`,
    'system',
    { ...(info.fromStage === undefined ? {} : { stage: info.fromStage }) },
  )

  const spawnedMembers = revised.members.filter((member) => typeof member.sessionId === 'string' && member.sessionId !== '').length
  const notes = [
    `修订 r${info.revision} 已写入 factory.json；已通知 ${notified} 名成员（写邮箱，不强行叫醒）。`,
    info.preservedPassed.length > 0 ? `保留已通过阶段: ${info.preservedPassed.join('、')}。` : '没有需要保留的已通过阶段。',
    info.resetStages.length > 0 ? `重置阶段（round 清零、旧未结算尝试结清）: ${info.resetStages.join('、')}。` : '本次未重置阶段。',
  ]
  if (info.approvalRequired) notes.push('requireApproval=true：工厂已置为 halted；必须等用户明确确认后 factory_resume，再 factory_dispatch。')
  return {
    summary:
      `工厂 ${factoryId} 运行中计划修订 r${info.revision}：${info.reason}；`
      + `改动 ${info.changedFields.join('、')}；保留 passed ${info.preservedPassed.length} 个，重置 ${info.resetStages.length} 个阶段。`,
    factoryId,
    name: revised.name,
    brief: revised.brief,
    taskType: revised.taskType,
    pipeline: revised.pipeline,
    phase: revised.phase,
    planReviewState: revised.planReviewState ?? 'approved',
    securityTriggered: revised.securityTriggered,
    privacy: revised.privacy === true,
    maxMembers: call.config.maxMembers,
    team: revised.members.map((member) => roleRow(member.role)),
    stages: pipelineRows(revised.pipeline),
    reasoning: [info.reason],
    trimmed: [],
    trimmedRequired: [],
    overCap: false,
    factoryFile: planPath(call, factoryId),
    reusedPlan: false,
    spawnedMembers,
    childSessions: spawnedMembers,
    notes,
    nextAction: info.approvalRequired || revised.phase === 'halted'
      ? '把修订 r 与原因呈现给用户；用户明确确认后 factory_resume（写明确认），再 factory_dispatch。'
      : info.fromStage !== undefined
        ? `factory_dispatch 派发 ${info.fromStage}（重置后的第一个未完成阶段）；已通过阶段保留。`
        : '新 brief 已保存；用 factory_message 告知在跑成员；如需重跑未完成阶段，带 fromStage 再修订。',
    changedFields: info.changedFields,
    editedAt: info.at,
    revision: info.revision,
    ...(info.fromStage === undefined ? {} : { fromStage: info.fromStage }),
    resetStages: [...info.resetStages],
    preservedPassed: [...info.preservedPassed],
    approvalRequired: info.approvalRequired,
  }
}

/**
 * Revise a staged plan. Only legal while nothing has been spawned: once a member
 * has a session id the roster is frozen (its brief is already in its context), and
 * the refusal says so instead of silently diverging the plan from the running team.
 * Running/halted factories use the audited revision path above instead.
 */
export async function editFactoryPlan(call: ToolCallContext, input: EditPlanInput): Promise<EditPlanResult> {
  const factoryId = requireFactoryId(input.factoryId)
  const current = await loadFactory(call, factoryId)
  requireCaptainOf(call, current)
  if (current.phase === 'running' || current.phase === 'halted') {
    return await reviseRunningPlan(call, current, input)
  }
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
  const privacyInput = input.privacy
  if (briefInput !== undefined) changedFields.push('brief')
  if (nameInput !== undefined) changedFields.push('name')
  if (typeInput !== undefined) changedFields.push('taskType')
  if (input.members !== undefined && input.members.length > 0) changedFields.push('members')
  if (input.maxMembers !== undefined) changedFields.push('maxMembers')
  if (privacyInput !== undefined) changedFields.push('privacy')
  if (noteInput !== undefined) changedFields.push('note')
  if (changedFields.length === 0) {
    throw new FactoryToolError(
      'code-factory: 没有给出任何要修改的内容（brief / name / taskType / members / maxMembers / privacy / note 至少给一项）。',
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
      ...(decision.securityHits === undefined ? {} : { securityHits: [...decision.securityHits] }),
      ...(decision.securitySource === undefined ? {} : { securitySource: decision.securitySource }),
      ...(privacyInput === undefined ? {} : { privacy: privacyInput }),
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

  const evolutionNotes = await evolutionPlanNotes(call)
  return {
    ...projectPlan(
      call,
      edited,
      { maxMembers: cap, reasons: decision.reasons, trimmed: decision.trimmed, trimmedRequired: decision.trimmedRequired, overCap: decision.overCap },
      { reusedPlan: false, notes: ['修订后仍处于 awaiting_review：必须重新等待用户批准，再调用 factory_approve。', ...evolutionNotes] },
    ),
    changedFields,
    editedAt: edited.updatedAt,
  }
}
