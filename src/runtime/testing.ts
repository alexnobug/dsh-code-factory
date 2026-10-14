/**
 * testing.ts — the **offline fake-host model** for `runtime/scheduler.ts`, as
 * executable documentation.
 *
 * ## Why this file exists
 *
 * The scheduler decides "is this member stranded?" from one probe:
 * `ctx.agents.get(sessionId)` — `undefined` means **no executor is running this
 * member right now**, which is the only state in which re-dispatching a fresh
 * attempt cannot duplicate work (see the `scheduler.ts` header for the evidence
 * chain). Any offline test of that rule therefore needs a fake host that can
 * answer the probe *truthfully*. A hand-rolled host that answers a constant
 * `undefined` cannot, and it fails in a way that looks like a scheduler bug:
 *
 * > **The false-`gone` mechanism.** A `startContinuable` that returns a child id
 * > but never registers an Agent makes the *just-spawned* member look `gone` to
 * > the very next plan. The planner then (correctly, given its input) emits a
 * > **stranded recovery** — a fresh attempt with `consumesAttempt: true` —
 * > where the test expected `wait`. In t20/t21 this is exactly what turned
 * > assertions like *"a freshly spawned member is not re-dispatched"* red: the
 * > defect was in the fake host, not in the scheduler.
 *
 * So a fake host must model **residency**, and it must model it with the same
 * lifecycle the real service has:
 *
 * | test operation | what the real host does | what the fake must do |
 * |---|---|---|
 * | {@link FakeMemberHost.spawnChild} / a successful `startContinuable` | `ctx.agents.create()` publishes the child Agent, so `agents.get(id)` resolves | **register** the id with a live status |
 * | {@link FakeMemberHost.drainChild} / `drainContinuableChildren` | releases the Activation; the durable session survives | **unregister** the id (catalog row stays) |
 * | {@link FakeMemberHost.killSession} / {@link FakeMemberHost.killAllSessions} | a host restart: no Activation survives, the session is still on disk | **unregister** the id — *only this* should emulate a cold start |
 *
 * Residency and durability are two different questions and this model keeps them
 * apart: `agents` answers "is somebody executing it?" (the liveness probe) while
 * `catalog` answers "does the durable child still exist?" (what
 * `members.reconcileMembers` reads through `listChildren`). A cold restart clears
 * the former and keeps the latter — modelling that as "everything is gone" is the
 * mistake this file prevents.
 *
 * ## Assertions that depend on it
 *
 * - *"a live executor is never re-dispatched"*: spawn a member, let the host
 *   register it, plan again → `wait`, `dispatches.length === 0`. Without
 *   registration this assertion fails with a spurious recovery.
 * - *"a gone executor is re-dispatched with a fresh attempt"*: `killSession(id)`
 *   (or `killAllSessions()`), plan again → a recovery decision with
 *   `consumesAttempt: true` and `stages[].attempts` +1. Without the registry the
 *   two cases are indistinguishable, so neither assertion means anything.
 * - *"once the executor is back the recovery stops"*: deliver a turn and let the
 *   fake mark the child `running` again → the next plan returns to `wait`.
 *
 * ## Usage
 *
 * ```ts
 * import { createFakeMemberHost } from 'dsh-code-factory/lib/runtime/testing.js'
 * import { planStageDispatch } from 'dsh-code-factory/lib/runtime/scheduler.js'
 *
 * const host = createFakeMemberHost()
 * await host.ctx.subagents.startContinuable({ provider: 'spawn', label: 'PM', request: {}, signal })
 * const plan = planStageDispatch({ state, now: Date.now(), attempts: [], ...host.probes })
 * // host.calls.delivered / host.calls.startContinuable / host.isResident(id) for assertions
 * ```
 *
 * The two failure modes worth testing against are available as options
 * ({@link FakeMemberHostOptions.withoutAgentRegistry} → the probe answers
 * `unknown`; {@link FakeMemberHostOptions.forgetEverySession} → every member looks
 * `gone`), so a suite can assert the *difference* instead of guessing at it.
 *
 * This module performs no I/O, never touches a real host, and is safe to import
 * from any host-side test or diagnostic.
 *
 * @module dsh-code-factory/runtime/testing
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock, MessageId, MessageSource } from '@deepseek-ai/dsh-llm'
import type { ToolRestriction } from '@deepseek-ai/dsh-tools'
import type { SchedulerInputs } from './scheduler.js'
import { MEMBER_BASE_TOOL_NAMES, CAPTAIN_TOOL_NAMES } from './tool-surface.js'

/* --------------------------------------------------------------- types */

/** Live status a fake member can report. */
export type FakeAgentStatus = 'idle' | 'running'

/** One resident fake agent. */
export interface FakeAgent {
  readonly id: string
  status: FakeAgentStatus
}

/** One durable catalog row (survives a cold restart, unlike residency). */
export interface FakeCatalogRow {
  readonly id: string
  readonly label: string
  readonly mode: 'continuable' | 'one-shot'
  readonly createdAt: number
}

/** Everything a fake host recorded, for assertions. */
export interface FakeHostCalls {
  /** Every `startContinuable` spec, in order. */
  readonly startContinuable: { readonly provider: string; readonly label: string; readonly toolFilter?: ToolRestriction; readonly promptText?: string }[]
  /** Every delivered turn: which child, which mode, which text. */
  readonly delivered: { readonly childId: string; readonly mode: 'queue' | 'steer'; readonly text: string }[]
  /** Every interrupt request. */
  readonly interrupted: string[]
  /** Every drain request. */
  readonly drained: string[]
  /** Every `listChildren` catalogue read (mutable counter: it is incremented in place). */
  catalogReads: number
}

/** Knobs for {@link createFakeMemberHost}. */
export interface FakeMemberHostOptions {
  /** Provider name this host registers (default `'spawn'`). */
  readonly provider?: string
  /** Deterministic child ids; defaults to `child-1`, `child-2`, … */
  readonly nextChildId?: () => string
  /** Deliveries reject with this error (e.g. a `NOT_RESUMABLE` `SubagentError`). */
  readonly deliveryError?: Error
  /** `startContinuable` rejects with this message. */
  readonly spawnError?: string
  /** Tools the fake registry reports (defaults to the real member + captain tools). */
  readonly registeredTools?: readonly string[]
  /**
   * Omit `ctx.agents` entirely — the **probe-unavailable** composition, where the
   * planner can only answer `unknown` and must fail safe (`wait`, no recovery).
   */
  readonly withoutAgentRegistry?: boolean
  /**
   * Keep `ctx.agents` but answer `undefined` for every id — the **naive fake
   * host**. Every member, including one that was just spawned, is classified
   * `gone`, so the planner emits a recovery. Use it only to prove that a suite
   * would catch that regression.
   */
  readonly forgetEverySession?: boolean
}

/** The fake host handed to a test. */
export interface FakeMemberHost {
  /** `Context`-shaped plugin context (`subagents` / `agents` / `tools`). */
  readonly ctx: Context
  /** Resident agents, keyed by child id. */
  readonly agents: Map<string, FakeAgent>
  /** Durable catalog rows, keyed by child id (survive {@link killSession}). */
  readonly catalog: Map<string, FakeCatalogRow>
  readonly calls: FakeHostCalls
  /**
   * Probes ready to spread into `planStageDispatch(...)`.
   *
   * **Empty in `withoutAgentRegistry` mode** — that is the point: a composition
   * with no agent registry has no liveness probe at all, and the scheduler's
   * "unknown probe" path is only reachable when `isLive` is *absent* (returning
   * `false` would mean something entirely different: "the probe answered, and no
   * executor exists" ⇒ `gone`).
   */
  readonly probes: Partial<Pick<SchedulerInputs, 'isLive' | 'isRunning'>>
  /** Register a resident child — what a real `startContinuable` does by publishing the Agent. */
  spawnChild(childId: string, status?: FakeAgentStatus, label?: string): void
  /** Mark a resident child `running` — what accepting a turn does. */
  markRunning(childId: string): void
  /** Unregister a resident child — what `drainContinuableChildren` does (session survives). */
  drainChild(childId: string): void
  /** Emulate a cold restart of **one** member session: residency gone, session kept. */
  killSession(childId: string): void
  /** Emulate a host restart: every Activation gone, every durable session kept. */
  killAllSessions(): void
  /** Whether the planner's liveness probe would find an executor. */
  isResident(childId: string): boolean
}

/* ----------------------------------------------------------- the model */

/** Default child-id allocator: `child-1`, `child-2`, … */
function defaultChildIds(): () => string {
  let index = 0
  return () => {
    index += 1
    return `child-${index}`
  }
}

const DEFAULT_TOOLS: readonly string[] = [...MEMBER_BASE_TOOL_NAMES, ...CAPTAIN_TOOL_NAMES, 'read', 'write', 'pwsh']

/**
 * Builds a fake host that models agent residency and the durable catalog.
 *
 * @param options - provider name, failure injection and the two deliberate
 *   anti-models (`withoutAgentRegistry`, `forgetEverySession`).
 * @returns the host, its recorded calls and its probes.
 */
export function createFakeMemberHost(options: FakeMemberHostOptions = {}): FakeMemberHost {
  const providerName = options.provider ?? 'spawn'
  const nextChildId = options.nextChildId ?? defaultChildIds()
  const registeredTools = new Set(options.registeredTools ?? DEFAULT_TOOLS)
  const agents = new Map<string, FakeAgent>()
  const catalog = new Map<string, FakeCatalogRow>()
  const calls: FakeHostCalls = {
    startContinuable: [],
    delivered: [],
    interrupted: [],
    drained: [],
    catalogReads: 0,
  }

  const spawnChild = (childId: string, status: FakeAgentStatus = 'idle', label = 'member'): void => {
    agents.set(childId, { id: childId, status })
    if (!catalog.has(childId)) {
      catalog.set(childId, { id: childId, label, mode: 'continuable', createdAt: Date.now() })
    }
  }

  const symbols = { deliver: Symbol.for('dsh.subagent.deliverPrompt') }
  const deliver = async (
    _parent: unknown,
    childId: string,
    content: readonly ContentBlock[],
    _source: MessageSource,
    _signal: AbortSignal,
    mode: 'queue' | 'steer',
  ): Promise<string> => {
    if (options.deliveryError !== undefined) throw options.deliveryError
    calls.delivered.push({
      childId,
      mode,
      text: content.map((block) => (block.type === 'text' ? block.text : '')).join(''),
    })
    // Accepting a turn starts a turn: a resident child becomes `running`. A
    // non-resident one would be cold-resumed by the real host, which is the
    // recoverable case the scheduler relies on — so it gets a resident agent too.
    const existing = agents.get(childId)
    if (existing === undefined) spawnChild(childId, 'running')
    else existing.status = 'running'
    return `msg-${calls.delivered.length}`
  }

  const subagents = {
    async startContinuable(spec: {
      readonly provider: string
      readonly label: string
      readonly request?: { readonly prompt?: readonly ContentBlock[]; readonly toolFilter?: ToolRestriction }
    }): Promise<{ childId: string; messageId: string }> {
      if (options.spawnError !== undefined) throw new Error(options.spawnError)
      const childId = nextChildId()
      spawnChild(childId, 'running', spec.label)
      calls.startContinuable.push({
        provider: spec.provider,
        label: spec.label,
        ...(spec.request?.toolFilter === undefined ? {} : { toolFilter: spec.request.toolFilter }),
        ...(spec.request?.prompt === undefined
          ? {}
          : { promptText: spec.request.prompt.map((block) => (block.type === 'text' ? block.text : '')).join('') }),
      })
      return { childId, messageId: `msg-start-${calls.startContinuable.length}` }
    },
    getProvider(name: string): { name: string; capabilities: Record<string, boolean>; prepareContinuable: () => Promise<unknown> } | undefined {
      if (name !== providerName) return undefined
      return {
        name: providerName,
        // Deliberately all-false: continuable children are gated by
        // `prepareContinuable` alone, and the scheduler must not read these flags.
        capabilities: { agentOptions: false, outputSchema: false, depthLimit: false, toolFilter: false, persona: false },
        prepareContinuable: async () => ({}),
      }
    },
    list: (): string[] => [providerName],
    interrupt(childId: string): void {
      calls.interrupted.push(childId)
      const agent = agents.get(childId)
      if (agent !== undefined) agent.status = 'idle'
    },
    async drainContinuableChildren(_parent: unknown, childIds: readonly string[]): Promise<void> {
      for (const childId of childIds) {
        calls.drained.push(childId)
        agents.delete(childId) // residency released; the catalog row stays
      }
    },
    async listChildren(): Promise<readonly FakeCatalogRow[]> {
      calls.catalogReads += 1
      return [...catalog.values()]
    },
    [symbols.deliver]: deliver,
    async sendMessage(
      _sender: unknown,
      childId: string,
      content: readonly ContentBlock[],
      _opts: unknown,
    ): Promise<MessageId> {
      return (await deliver(undefined, childId, content, { kind: 'user' }, new AbortController().signal, 'steer')) as MessageId
    },
  }

  const agentsService = options.forgetEverySession === true ? { get: () => undefined } : { get: (id: string) => agents.get(id) }
  const tools = {
    get: (name: string) => (registeredTools.has(name) ? { name } : undefined),
    view: () => ({ restrictableNames: new Set(registeredTools) }),
  }

  const ctx = {
    subagents,
    tools,
    get(name: string) {
      return name === 'subprocess' ? undefined : undefined
    },
    ...(options.withoutAgentRegistry === true ? {} : { agents: agentsService }),
  } as unknown as Context

  const probes: FakeMemberHost['probes'] =
    options.withoutAgentRegistry === true
      ? {} // no registry ⇒ no probe ⇒ the planner's `unknown` path (fail safe)
      : options.forgetEverySession === true
        ? naiveProbes()
        : {
            // Reads residency exactly like `members.memberLiveness` does, so a test
            // and the production probe cannot disagree about what "gone" means.
            isLive: (sessionId: string) => agents.has(sessionId),
            isRunning: (sessionId: string) => {
              const agent = agents.get(sessionId)
              return agent === undefined ? undefined : agent.status === 'running'
            },
          }

  return {
    ctx,
    agents,
    catalog,
    calls,
    probes,
    spawnChild,
    markRunning: (childId: string) => {
      const agent = agents.get(childId)
      if (agent !== undefined) agent.status = 'running'
    },
    drainChild: (childId: string) => {
      agents.delete(childId)
    },
    killSession: (childId: string) => {
      agents.delete(childId)
    },
    killAllSessions: () => {
      agents.clear()
    },
    isResident: (childId: string) => agents.has(childId),
  }
}

/**
 * The probes a **naive** fake host produces — the anti-model documented at the top
 * of this file.
 *
 * Kept as a named export so a suite can assert the regression it causes instead of
 * re-deriving it: with these probes a freshly spawned member is classified `gone`
 * and the planner answers with a stranded recovery.
 *
 * @returns probes that claim no member is ever resident.
 */
export function naiveProbes(): Partial<Pick<SchedulerInputs, 'isLive' | 'isRunning'>> {
  return { isLive: () => false, isRunning: () => undefined }
}

/** Re-exported for tests that need the symbol the fake host installs. */
export const FAKE_HOST_DELIVER_SYMBOL_KEY = 'dsh.subagent.deliverPrompt'

/** Structural helper: is this value one of the fake host's agents? */
export function isFakeAgent(value: unknown): value is FakeAgent {
  if (value === null || typeof value !== 'object') return false
  const candidate = value as { id?: unknown; status?: unknown }
  return typeof candidate.id === 'string' && (candidate.status === 'idle' || candidate.status === 'running')
}

/** Narrowing convenience for tests that read `ctx.agents.get` directly. */
export function fakeAgentAt(host: FakeMemberHost, childId: string): Agent | undefined {
  const agent = host.agents.get(childId)
  return agent === undefined ? undefined : (agent as unknown as Agent)
}
