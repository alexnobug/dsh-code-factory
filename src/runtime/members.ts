/**
 * members.ts — the member lifecycle: spawn → deliver → interrupt → drain.
 *
 * A "member" is one durable **continuable** child agent of the captain
 * (实施方案 §2.1: 当前会话即队长，成员为 durable 子代理). Durable means the
 * member keeps its conversation across turns *and* across harness restarts: the
 * captain queues its next turn through the inbox, the member works through its
 * turn, reports through `factory_report`, and goes idle again — exactly the model
 * the reference plugin `@nanmicoder/dsh-agent-teams` established.
 *
 * API shape (verified, 0.2.1-rc.2):
 *
 * ```ts
 * const started = await ctx.subagents.startActivation({
 *   provider, label,               // provider NAME string, not the provider object
 *   request: { parent, prompt, agentOptions },  // no `brief`, no top-level `parent`
 *   signal,
 *   delivery: 'parent',            // the captain model receives the settlement notice
 * })
 * started.childId   // durable child session id → factory.json members[].sessionId
 * started.messageId // OPTIONAL — only a reserved-childId start guarantees one
 * ```
 * — live `Service.listService {service:'subagents'}`;
 *   `node_modules/@deepseek-ai/dsh-subagent/lib/types/index.d.ts:135-146` (service)
 *   and `lib/types/types.d.ts:25-52` (`SubagentActivationSpec` / `SubagentActivation`).
 *
 * `persona` / `toolFilter` are no longer part of the public start request in
 * 0.2.1-rc.2 — the host composes a fresh local child from the preset composition
 * and only replays a historical descriptor's `persona` / `toolFilter` on cold
 * resume. The plugin still forwards both; {@link MemberStartRequest} records what
 * that means on each host generation.
 *
 * **`maxDepth` is deliberately not sent.** See
 * `compat.installMemberDelegationGuard` for the full argument: `maxDepth` caps the
 * depth of *this creation* (`childDepth = parent + 1`, then
 * `childDepth > maxDepth ⇒ SubagentDepthError`,
 * `lib/types/child-agent.js:32-38`), so `maxDepth: 0` rejects the member itself
 * rather than stopping the member from delegating. The depth-0 rule is enforced
 * by the member toolFilter (no delegation tool is visible) plus the parent-chain
 * guard.
 *
 * Failure policy: a spawn failure is a **recorded outcome**, not an exception.
 * `state.members[].spawnError` is what the captain sees in `factory_status`, and
 * the returned result carries the same reason plus the provider audit so the
 * caller can persist and report without re-deriving anything.
 *
 * @module dsh-code-factory/runtime/members
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import type { SubagentActivationSpec, SubagentStartRequest } from '@deepseek-ai/dsh-subagent'
import type { ToolRestriction } from '@deepseek-ai/dsh-tools'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { FactoryState, LessonRecord, MemberState, RoleDef } from '../shared/types.js'
import { canonicalRoleId } from '../domain/roles.js'
import { LESSON_PROMPT_LIMIT, renderMemberBrief, renderStageDispatch } from '../prompt/member-brief.js'
import type { MemberDispatchFocus } from '../prompt/member-brief.js'
import { selectLessonsForRole } from '../store/evolution.js'
import { runDetachedFromFactoryLocks } from '../store/lock.js'
import { transitionMember } from '../store/state.js'
import { logLine } from '../tools/context.js'
import {
  asSessionId,
  deliverToMember,
  describeError,
  dispatchSource,
  drainMemberChildren,
  errorCodeOf,
  interruptMemberTurn,
  listMemberChildren,
  startWithLenientFilter,
  textContent,
} from './compat.js'
import type { MemberDeliveryMode, MemberDeliveryReceipt } from './compat.js'
import { describeProviderVerdict, inspectMemberProvider } from './provider-guard.js'
import { computeMemberToolFilter, probeToolSurface, validateMemberBaseTools } from './tool-surface.js'

/* ------------------------------------------------------- the start request */

/**
 * The plugin's member start request.
 *
 * 0.2.1-rc.2 narrowed the public surface: `SubagentActivationSpec.request` is
 * `Omit<SubagentStartRequest, 'label' | 'signal'>` and no longer declares
 * `persona` / `toolFilter`. A fresh local child is composed from the caller's
 * preset composition (`applyChildComposition` in `dsh-subagent/lib/index.js`),
 * and the continuation manager replays `persona` / `toolFilter` only from the
 * descriptor of a **historical** child it cold-resumes.
 *
 * The plugin still forwards both fields, for two reasons:
 *  - the shipped host model (`testing.ts`) and a 0.2.0 host honour them; the
 *    member tool-surface invariant ("members see only their three factory
 *    tools") was built on this deny-filter, and dropping it would silently widen
 *    every member's tool surface wherever it *is* honoured;
 *  - a request that stops recording the role's persona would silently change
 *    what the member is.
 *
 * On a 0.2.1 host these two fields are inert: the host composes the child from
 * the preset composition, so the filter is a recorded intent rather than an
 * enforced boundary there. That host capability change is documented in
 * `docs/API-CONTRACTS.md` §1.4 and `docs/limitations.md` §5 — it is a host-side
 * limitation, not a plugin claim of support.
 */
interface MemberStartRequest extends Omit<SubagentStartRequest, 'label' | 'signal'> {
  readonly persona: string
  readonly toolFilter: ToolRestriction
}

/* ------------------------------------------------------------------ consts */

/** Default label prefix so a member is recognisable in the host's agent list. */
export const MEMBER_LABEL_SUFFIX_SEPARATOR = '@'

/** How long a dispatch message may be before it is trimmed for the label. */
const LABEL_MAX_CHARS = 80

/* ------------------------------------------------------------------ config */

/** Everything a spawn needs besides the roster record. */
export interface MemberSpawnOptions {
  /**
   * Registered `ctx.subagents` provider name (`Config.memberProvider`).
   * Validated by `provider-guard`, never assumed.
   */
  readonly provider: string
  /**
   * Member-relative descendant budget. `0` (default) = members may not delegate;
   * enforced through the toolFilter and the parent-chain guard, never `maxDepth`.
   */
  readonly memberDepth?: number
  /** Explicit LLM route override; otherwise the member record's snapshot is used. */
  readonly agentOptions?: AgentOptions
  /** Label override; defaults to `<角色名>@<factoryId>`. */
  readonly label?: string
  /** Extra tool names to deny for this member (validated against the registry). */
  readonly extraDeny?: readonly string[]
  /** Full replacement for the initial prompt; defaults to `renderMemberBrief`. */
  readonly initialPrompt?: string
  /** Stage/round context for the default initial prompt. */
  readonly focus?: MemberDispatchFocus
  /**
   * The workspace evolution ledger. When the caller does not override
   * `initialPrompt`, the role's lessons are selected from it and rendered into
   * the default brief — the spawn turn must carry the history too.
   */
  readonly lessons?: readonly LessonRecord[]
  /** Clock override for deterministic tests. */
  readonly now?: () => number
}

/* ---------------------------------------------------------------- results */

/** Successful first-time spawn. */
export interface MemberSpawnSuccess {
  readonly ok: true
  readonly reused: false
  readonly role: string
  readonly label: string
  /** Durable child session id, also written to `state.members[].sessionId`. */
  readonly childId: string
  /**
   * Inbox id of the accepted initial prompt, when the host reports one.
   *
   * `startActivation` guarantees a message id only for a start that reserves its
   * own `childId` (`dsh-subagent/lib/types/index.d.ts:135-146`). The plugin lets
   * the host allocate the child id, so a host that does not publish an inbox id
   * for an allocated child returns none — `AppliedDispatch.messageId` is optional
   * for exactly that reason, and the spawn result stays honest by omitting it.
   */
  readonly messageId?: string
  /** The filter that was actually accepted by the host. */
  readonly toolFilter: ToolRestriction
  /** Names removed because the host reported them as unknown. */
  readonly droppedTools: readonly string[]
  /** Names the filter denies (the member-surface audit). */
  readonly deniedTools: readonly string[]
  readonly promptChars: number
  readonly detail: string
}

/** Existing member reused instead of spawning a second one. */
export interface MemberSpawnReused {
  readonly ok: true
  readonly reused: true
  readonly role: string
  readonly childId: string
  readonly detail: string
}

/** Failed spawn; the reason is also written to `state.members[].spawnError`. */
export interface MemberSpawnFailure {
  readonly ok: false
  readonly reused: false
  readonly role: string
  /** Machine-ish code for the caller's own branching. */
  readonly code: 'unknown-role' | 'not-in-roster' | 'provider' | 'tool-surface' | 'start-failed' | 'cancelled'
  /** Human-readable reason (identical to what was stored on the member record). */
  readonly error: string
  /** Provider names, so the failure is actionable without another query. */
  readonly availableProviders: readonly string[]
  /** Names dropped from the filter before the failed attempt. */
  readonly droppedTools: readonly string[]
}

/** Outcome of {@link spawnMember}. */
export type MemberSpawnResult = MemberSpawnSuccess | MemberSpawnReused | MemberSpawnFailure

/** Outcome of {@link sendToMember}. */
export interface MemberSendResult {
  readonly ok: boolean
  readonly role: string
  readonly sessionId: string
  readonly mode: MemberDeliveryMode
  readonly via?: MemberDeliveryReceipt['via']
  readonly messageId?: string
  readonly error?: string
  /**
   * Harness error code of a failed delivery (`NOT_RESUMABLE`, `ACTIVATION_CLOSING`, …).
   * Kept separate from the message so the scheduler can tell "this session is dead"
   * (`NOT_RESUMABLE`) from "this delivery is temporarily impossible", which is
   * what makes the session-replacement recovery safe.
   */
  readonly errorCode?: string
  /** The exact text that was delivered (for the mailbox copy and the feed). */
  readonly text: string
}

/* --------------------------------------------------------------- helpers */

/** Canonical role id of a member record / role definition. */
export function memberRoleId(role: RoleDef | string): string {
  return canonicalRoleId(typeof role === 'string' ? role : role.id)
}

/** Finds one member record, canonicalising the role spelling. */
export function findMember(state: FactoryState, role: RoleDef | string): MemberState | undefined {
  const id = memberRoleId(role)
  return state.members.find((member) => canonicalRoleId(member.role) === id)
}

/** Member label used for `startActivation({ label })` and the agent list. */
export function memberLabel(role: RoleDef, state: FactoryState): string {
  const raw = `${role.title}${MEMBER_LABEL_SUFFIX_SEPARATOR}${state.id}`
  return raw.length > LABEL_MAX_CHARS ? raw.slice(0, LABEL_MAX_CHARS) : raw
}

/** Resolves the LLM route options for one member (record snapshot or override). */
export function memberAgentOptions(member: MemberState, override?: AgentOptions): AgentOptions | undefined {
  if (override !== undefined) return override
  const options: AgentOptions = {}
  if (typeof member.provider === 'string' && member.provider.length > 0) options.provider = member.provider
  if (typeof member.model === 'string' && member.model.length > 0) options.model = member.model
  if (typeof member.reasoningEffort === 'string' && member.reasoningEffort.length > 0) {
    options.reasoningEffort = ReasoningEffortId(member.reasoningEffort)
  }
  return Object.keys(options).length > 0 ? options : undefined
}

/** Live facts about one member session, resolved from the agent registry. */
export interface MemberLiveness {
  readonly live: boolean
  readonly running: boolean
  readonly status: 'running' | 'idle' | 'ready'
}

/**
 * Reads one member's live activity.
 *
 * `ctx.agents.get(id)` is the registry lookup (`dsh-agent/lib/types/index.d.ts:343`)
 * and `Agent.status` is the live lifecycle state (`runtime-types.d.ts:147`).
 * `ready` means the session is durable but not resident — a cold resume on the
 * next delivery brings it back.
 *
 * @param ctx - the plugin context (injects `agents`).
 * @param sessionId - the member's durable child session id.
 * @returns the liveness triple.
 */
export function memberLiveness(ctx: Context, sessionId: string): MemberLiveness {
  const agent = lookupAgent(ctx, sessionId)
  if (agent === undefined) return { live: false, running: false, status: 'ready' }
  const running = agent.status === 'running'
  return { live: true, running, status: running ? 'running' : 'idle' }
}

function lookupAgent(ctx: Context, sessionId: string): Agent | undefined {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
  const agents = ctx.agents as unknown as { get?(id: string): Agent | undefined } | undefined
  if (agents === undefined || typeof agents.get !== 'function') return undefined
  try {
    return agents.get.call(agents, sessionId)
  } catch (error) {
    // A registry that throws is not the same fact as "this session is gone".
    // `memberLiveness` maps `undefined` to `{ live: false, status: 'ready' }`, so
    // a silent swallow here would let the planner call a resident member cold (or
    // strand a live one) while claiming it knows. Report it, keep the documented
    // absent fallback: the caller must not gain a new failure mode.
    logLine(ctx, 'warn', `agent registry lookup failed for session ${sessionId}: ${describeError(error)}`)
    return undefined
  }
}

function failure(
  role: RoleDef | string,
  code: MemberSpawnFailure['code'],
  error: string,
  availableProviders: readonly string[] = [],
  droppedTools: readonly string[] = [],
): MemberSpawnFailure {
  return { ok: false, reused: false, role: memberRoleId(role), code, error, availableProviders, droppedTools }
}

function recordSpawnError(member: MemberState | undefined, reason: string): void {
  if (member === undefined) return
  member.spawnError = reason
  transitionMember(member, 'error')
}

/**
 * Merges the role's historical lessons into a dispatch focus.
 *
 * Pure and idempotent: an explicit `focus.lessons` always wins (the caller may
 * have selected a narrower set), and a ledger with nothing for this role leaves
 * the focus untouched — no empty 「历史教训」 block is ever emitted.
 *
 * @param focus - the caller's focus, when it has one.
 * @param lessons - the whole evolution ledger, when the caller read it.
 * @param role - canonical role id to select lessons for.
 * @returns the focus to render, or the original (possibly `undefined`).
 */
function focusWithLessons(
  focus: MemberDispatchFocus | undefined,
  lessons: readonly LessonRecord[] | undefined,
  role: string,
): MemberDispatchFocus | undefined {
  if (lessons === undefined || lessons.length === 0) return focus
  if (focus?.lessons !== undefined) return focus
  const selected = selectLessonsForRole(lessons, role, undefined, LESSON_PROMPT_LIMIT)
  if (selected.length === 0) return focus
  return { ...(focus ?? {}), lessons: selected }
}

/* ------------------------------------------------------------ spawnMember */

/**
 * Spawns one member as a durable continuable child of the captain.
 *
 * Preflight order (every step fails loud, never degrades):
 *  1. the role exists and is on this factory's roster;
 *  2. the provider exists and implements `prepareContinuable`;
 *  3. the three member factory tools are registered;
 *  4. the toolFilter is computed from the **live registry** and forwarded through
 *     the unknown-name-retry (`compat.startWithLenientFilter`).
 *
 * On success `state.members[].sessionId` is filled and the member becomes `idle`:
 * the initial prompt *is* its first dispatch, so the member starts working in the
 * very turn that prompt opens (the scheduler moves the record to `working` with
 * the stage it dispatched). On failure `state.members[].spawnError` carries the
 * reason.
 *
 * The caller owns persistence (`store.mutate` wraps this call); this function only
 * mutates the in-memory record it was handed.
 *
 * @param ctx - plugin context (injects `subagents`, `agents`, `tools`).
 * @param caller - the exact live captain agent (the member's direct parent).
 * @param role - the role definition to instantiate.
 * @param state - the factory record whose member slot is filled.
 * @param signal - caller cancellation, forwarded to the start.
 * @param options - provider name and spawn knobs.
 * @returns the outcome; a failure is returned, never thrown.
 */
export async function spawnMember(
  ctx: Context,
  caller: Agent,
  role: RoleDef,
  state: FactoryState,
  signal: AbortSignal,
  options: MemberSpawnOptions,
): Promise<MemberSpawnResult> {
  const roleId = memberRoleId(role)
  const member = findMember(state, roleId)
  if (member === undefined) {
    return failure(
      roleId,
      'not-in-roster',
      `code-factory: 角色 "${roleId}" 不在工厂 ${state.id} 的编制里 —— 先经 factory_plan / factory_edit_plan 入编。`,
    )
  }
  if (typeof member.sessionId === 'string' && member.sessionId.length > 0 && member.status !== 'removed') {
    return {
      ok: true,
      reused: true,
      role: roleId,
      childId: member.sessionId,
      detail: `复用已有成员会话 ${member.sessionId}（状态 ${member.status}）`,
    }
  }
  if (signal.aborted) {
    const reason = 'code-factory: 创建成员前调用已被取消'
    recordSpawnError(member, reason)
    return failure(roleId, 'cancelled', reason)
  }

  const verdict = inspectMemberProvider(ctx, options.provider)
  if (!verdict.ok || verdict.provider === undefined) {
    const reason = describeProviderVerdict(verdict)
    recordSpawnError(member, reason)
    return failure(roleId, 'provider', reason, verdict.available)
  }

  const probe = probeToolSurface(ctx, caller)
  const baseTools = validateMemberBaseTools(probe)
  if (!baseTools.ok) {
    recordSpawnError(member, baseTools.reason)
    return failure(roleId, 'tool-surface', baseTools.reason, verdict.available)
  }

  const computed = computeMemberToolFilter(probe, {
    memberDepth: options.memberDepth ?? 0,
    extraDeny: options.extraDeny,
    keep: role.tools,
  })

  const prompt = options.initialPrompt ?? renderMemberBrief(role, state, focusWithLessons(options.focus, options.lessons, roleId))
  const label = options.label ?? memberLabel(role, state)
  const agentOptions = memberAgentOptions(member, options.agentOptions)
  const request: MemberStartRequest = {
    parent: caller,
    prompt: textContent(prompt),
    persona: role.systemPrompt,
    toolFilter: computed.filter,
    ...(agentOptions !== undefined ? { agentOptions } : {}),
  }

  try {
    const started = await runDetachedFromFactoryLocks(() => startWithLenientFilter(
      (toolFilter) => {
        const attempt: MemberStartRequest = { ...request, toolFilter }
        const spec: SubagentActivationSpec = {
          provider: verdict.name,
          label,
          request: attempt,
          signal,
          // Parent delivery: the captain's model receives the member's settlement
          // notice. `caller` would only resolve `activation.result`, and this
          // plugin never awaits it — the spawn returns before the member's first
          // turn ends — so that notice would have nowhere to go.
          delivery: 'parent',
        }
        return ctx.subagents.startActivation(spec)
      },
      computed.filter,
    ))
    const childId = String(started.value.childId)
    member.sessionId = childId
    transitionMember(member, 'idle', (options.now ?? Date.now)())
    member.startedAt = (options.now ?? Date.now)()
    delete member.spawnError
    return {
      ok: true,
      reused: false,
      role: roleId,
      label,
      childId,
      ...(started.value.messageId !== undefined ? { messageId: String(started.value.messageId) } : {}),
      toolFilter: started.filter,
      droppedTools: [...computed.droppedUnknown, ...started.dropped],
      deniedTools: computed.denied,
      promptChars: prompt.length,
      detail:
        `已创建成员 ${role.title}（${childId}）；${computed.summary}`
        + (started.dropped.length > 0 ? `；宿主拒绝的过滤器名已剔除并重试: ${started.dropped.join(', ')}` : ''),
    }
  } catch (error) {
    const reason = `code-factory: 创建成员 ${role.title} 失败 —— ${describeError(error)}`
    recordSpawnError(member, reason)
    return failure(roleId, 'start-failed', reason, verdict.available, computed.droppedUnknown)
  }
}

/* ------------------------------------------------------------- delivering */

/** Options for {@link sendToMember}. */
export interface SendToMemberOptions {
  /** `queue` = a distinct turn (dispatch / rework); `steer` = nearest step (notice). */
  readonly mode?: MemberDeliveryMode
  /** Stage id stamped into the message source. */
  readonly stage?: string
  /** Clock override for deterministic tests. */
  readonly now?: () => number
}

/**
 * Delivers one message to a member.
 *
 * `queue` is the dispatch path: the message becomes its own turn, so a rework
 * note never merges into a step the member is already running. The delivery also
 * **wakes** the member — an idle one starts a turn, an absent (cold) one resumes
 * from persistence — which is what makes "打回后唤醒责任人" work
 * (`dsh-subagent/lib/types/index.d.ts:143-156`).
 *
 * @param ctx - plugin context.
 * @param caller - the exact live captain agent.
 * @param member - the member record (updated with `working` / `rework` status).
 * @param text - the message body.
 * @param signal - caller cancellation.
 * @param options - delivery mode and source fields.
 * @returns the outcome; a failure is returned with `ok: false`.
 */
export async function sendToMember(
  ctx: Context,
  caller: Agent,
  member: MemberState,
  text: string,
  signal: AbortSignal,
  options: SendToMemberOptions = {},
): Promise<MemberSendResult> {
  const role = canonicalRoleId(member.role)
  const mode = options.mode ?? 'queue'
  const sessionId = member.sessionId ?? ''
  if (sessionId.length === 0) {
    return { ok: false, role, sessionId, mode, text, error: `成员 ${role} 还没有会话 id（spawnError: ${member.spawnError ?? '未创建'}）` }
  }
  try {
    const receipt = await runDetachedFromFactoryLocks(() => deliverToMember(
      ctx.subagents,
      caller,
      sessionId,
      text,
      signal,
      mode,
      dispatchSource({ stage: options.stage, role }),
    ))
    return { ok: true, role, sessionId, mode, via: receipt.via, messageId: receipt.messageId, text }
  } catch (error) {
    const code = errorCodeOf(error)
    return {
      ok: false,
      role,
      sessionId,
      mode,
      text,
      error: describeError(error),
      ...(code === undefined ? {} : { errorCode: code }),
    }
  }
}

/** Options for {@link dispatchToMember}. */
export interface DispatchToMemberOptions extends SendToMemberOptions {
  /** Stage/round/rework context rendered into the dispatch text. */
  readonly focus: MemberDispatchFocus
  /**
   * The workspace evolution ledger. Lessons are selected per role (default 6)
   * and merged into the focus unless the caller already supplied `focus.lessons`
   * — so both the spawn brief and every later steer carry the history.
   */
  readonly lessons?: readonly LessonRecord[]
  /** Send as a rework note (`steer`) instead of a fresh stage turn (`queue`). */
  readonly rework?: boolean
  /** Override the rendered text. */
  readonly text?: string
}

/**
 * Renders and delivers one stage dispatch (or rework note) to a member, writing
 * the member status the scheduler relies on.
 *
 * @param ctx - plugin context.
 * @param caller - the exact live captain agent.
 * @param role - the role definition (for the brief body).
 * @param state - the factory record.
 * @param signal - caller cancellation.
 * @param options - focus, mode and optional text override.
 * @returns the send outcome plus the rendered text.
 */
export async function dispatchToMember(
  ctx: Context,
  caller: Agent,
  role: RoleDef,
  state: FactoryState,
  signal: AbortSignal,
  options: DispatchToMemberOptions,
): Promise<MemberSendResult> {
  const member = findMember(state, role)
  if (member === undefined) {
    return {
      ok: false,
      role: memberRoleId(role),
      sessionId: '',
      mode: options.mode ?? 'queue',
      text: '',
      error: `角色 ${role.id} 不在编制里`,
    }
  }
  const focus = focusWithLessons(options.focus, options.lessons, memberRoleId(role)) ?? options.focus
  const text = options.text ?? renderStageDispatch(role, state, focus)
  const mode = options.mode ?? (options.rework === true ? 'steer' : 'queue')
  const result = await sendToMember(ctx, caller, member, text, signal, { ...options, mode })
  if (result.ok) {
    transitionMember(member, options.rework === true ? 'rework' : 'working', (options.now ?? Date.now)())
    member.currentStage = options.focus.stageId
    member.startedAt = member.startedAt ?? (options.now ?? Date.now)()
  }
  return result
}

/* ------------------------------------------------------------- interrupt */

/**
 * Interrupts one member's current turn.
 *
 * Never throws: an interrupt is best-effort cancellation, and a member that is
 * already idle is an accepted no-op. The reason is returned for the feed.
 *
 * @param ctx - plugin context.
 * @param caller - the exact live captain agent.
 * @param sessionId - the member's durable child session id.
 * @returns whether the authority was accepted.
 */
export function interruptMember(
  ctx: Context,
  caller: Agent,
  sessionId: string,
): { readonly ok: boolean; readonly error?: string } {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    return { ok: false, error: '成员没有会话 id，无需中断' }
  }
  // `interrupt` is a fire-and-return host call: the cancellation it schedules (and
  // anything the cancelled turn does while winding down) is an async descendant of
  // THIS call, so it must not inherit the caller's held-lock set either.
  return runDetachedFromFactoryLocks(() => interruptMemberTurn(ctx.subagents, caller, sessionId))
}

/* ----------------------------------------------------------------- drain */

/**
 * Releases several members at once (halt / delete / archive).
 *
 * @param ctx - plugin context.
 * @param caller - the exact live captain agent.
 * @param sessionIds - durable child session ids.
 * @param state - optional factory record whose members are marked `removed`.
 * @returns the drain outcome.
 */
export async function drainMembers(
  ctx: Context,
  caller: Agent,
  sessionIds: readonly string[],
  state?: FactoryState,
): Promise<{ readonly ok: boolean; readonly error?: string }> {
  const result = await runDetachedFromFactoryLocks(() => drainMemberChildren(ctx.subagents, caller, sessionIds))
  if (result.ok && state !== undefined) {
    for (const member of state.members) {
      if (member.sessionId !== undefined && sessionIds.includes(member.sessionId)) {
        transitionMember(member, 'removed')
      }
    }
  }
  return result
}

/**
 * Reconciles `factory.json` member sessions against the durable child catalog.
 *
 * After a harness restart the member ids survive on disk while the catalog is the
 * only authoritative list of what the captain actually owns. A recorded id with no
 * catalog row is reported as `missingFromCatalog` instead of being woken blindly.
 *
 * @param ctx - plugin context.
 * @param parentSessionId - the captain's session id.
 * @param state - the factory record.
 * @param signal - optional cancellation.
 * @returns the reconciliation report.
 */
export async function reconcileMembers(
  ctx: Context,
  parentSessionId: string,
  state: FactoryState,
  signal?: AbortSignal,
): Promise<{
  readonly catalogReadable: boolean
  readonly known: readonly string[]
  readonly missingFromCatalog: readonly string[]
  readonly orphanRows: readonly string[]
}> {
  const rows = await listMemberChildren(ctx.subagents, parentSessionId, signal, (detail) => {
    logLine(ctx, 'warn', detail)
  })
  const recorded = state.members
    .map((member) => member.sessionId)
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
  if (rows === undefined) {
    return { catalogReadable: false, known: recorded, missingFromCatalog: [], orphanRows: [] }
  }
  const catalogIds = new Set(rows.map((row) => row.id))
  const recordedSet = new Set(recorded)
  return {
    catalogReadable: true,
    known: recorded.filter((id) => catalogIds.has(id)),
    missingFromCatalog: recorded.filter((id) => !catalogIds.has(id)),
    orphanRows: rows.filter((row) => !recordedSet.has(row.id)).map((row) => row.id),
  }
}

/* ----------------------------------------------------------------- misc */

/** Exported for tests: the exact durable-id cast boundary. */
export { asSessionId }
