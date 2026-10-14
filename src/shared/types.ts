/**
 * Shared domain contract for code-factory.
 *
 * ZERO imports, on purpose: this module is compiled by BOTH tsc programs and is
 * bundled into the browser half. Keep it types-only plus small pure constants so
 * the client never drags host code into the bundle.
 *
 * @module dsh-code-factory/shared/types
 */

/* ------------------------------------------------------------------ roles */

/** Model tier a role prefers. Purely advisory: the member route is snapshotted at spawn. */
export type RoleTier = 'chat' | 'reasoner'

/** One job in the role registry. */
export interface RoleDef {
  /** Stable role id, also the mailbox key and the member name inside a factory. */
  readonly id: string
  /** Human-facing Chinese title, e.g. 产品经理. */
  readonly title: string
  /** Short uppercase badge shown on the cockpit roster, e.g. PM. */
  readonly codename: string
  readonly tier: RoleTier
  /** Classification swatch for the roster chip. NOT a semantic status colour. */
  readonly color: string
  /** One-line duty summary shown in the cockpit. */
  readonly duties: string
  /**
   * Artifact whitelist: workspace-relative POSIX path prefixes this role may
   * create or modify. Used for the member brief and for the completion-time
   * scope audit. A trailing `/` means "directory subtree".
   */
  readonly outputs: readonly string[]
  /** Non-negotiable rules injected into the member persona. */
  readonly ironRules: readonly string[]
  /** Role persona body injected as the member's `persona`. */
  readonly systemPrompt: string
  /** Extra tools this role may use, on top of the member tool surface. */
  readonly tools?: readonly string[]
}

/* ------------------------------------------------------------- task types */

/** One routable task family and the roster it implies. */
export interface TaskTypeDef {
  readonly id: string
  readonly label: string
  /** Lower-cased substring keywords matched against the brief. */
  readonly keywords: readonly string[]
  /** Default roster, in suggested join order. */
  readonly team: readonly string[]
  /** Pipeline template id. */
  readonly pipeline: PipelineId
}

/** Router output: which family matched, which roster, which pipeline. */
export interface TeamDecision {
  readonly taskType: string
  readonly team: readonly string[]
  readonly pipeline: PipelineId
  readonly reasoning: string
  readonly matchedKeywords: readonly string[]
  /** True when a human approval gate must confirm the roster before work starts. */
  readonly securityTriggered: boolean
}

/* ----------------------------------------------------------------- gates */

/** The five gate kinds. */
export type GateType = 'checklist' | 'keyword' | 'script' | 'composite' | 'dod'

/** One gate rule. Composite nests further rules. */
export interface GateDef {
  readonly type: GateType
  /**
   * Workspace-relative POSIX path of the artifact this gate inspects.
   * Required for `checklist` and `keyword`; optional elsewhere.
   */
  readonly artifact?: string
  /** `checklist`: every one of these headings must appear in the artifact. */
  readonly requiredSections?: readonly string[]
  /** `keyword`: a line containing this substring means pass. */
  readonly passWord?: string
  /** `keyword`: a line containing this substring means explicit fail. */
  readonly failWord?: string
  /** `script`: the command to run. Exit code 0 means pass. */
  readonly run?: string
  /** `composite`: every nested gate must pass (logical AND). */
  readonly checks?: readonly GateDef[]
}

/** Machine-checkable verdict of one gate evaluation. */
export interface GateResult {
  readonly type: GateType
  readonly ok: boolean
  /** Human-readable evidence, always populated (even on pass). */
  readonly detail: string
  /** Exit code for `script` gates. */
  readonly exitCode?: number
  /** Artifact the gate inspected, when applicable. */
  readonly artifact?: string
  readonly at: number
}

/* -------------------------------------------------------------- pipeline */

export type PipelineId = string

/** One stage of a pipeline template. */
export interface StageDef {
  readonly id: string
  readonly name: string
  /** Roles that work this stage. More than one means they run in parallel. */
  readonly roles: readonly string[]
  readonly gate: GateDef
  /** True when the user must confirm before the stage is considered passed. */
  readonly humanApproval?: boolean
  /** True when `roles` work concurrently. */
  readonly parallel?: boolean
  /** Stage id to return to when this stage's gate fails. Omit to retry in place. */
  readonly failGoto?: string
  /** Gate failures tolerated before the engine escalates to the human. */
  readonly maxRounds: number
}

/** All pipeline templates, keyed by id. */
export type Pipelines = Readonly<Record<PipelineId, readonly StageDef[]>>

/* ------------------------------------------------------------------- DoD */

/** How a DoD item is machine-verified. */
export type DodKind = 'file' | 'keyword' | 'script' | 'git' | 'crossref'

/** One Definition-of-Done item. */
export interface DodItemDef {
  readonly id: number
  readonly label: string
  readonly kind: DodKind
  /** Workspace-relative artifact this item inspects. */
  readonly artifact?: string
  /** `keyword`: substring that must be present. `file`: must exist. */
  readonly expect?: string
  /** `script`: command that must exit 0. */
  readonly run?: string
  /** Skip this item when the factory did not trigger the security path. */
  readonly securityOnly?: boolean
}

/** Evaluated DoD item. */
export interface DodState {
  readonly id: number
  readonly label: string
  readonly ok: boolean
  readonly evidence?: string
}

/* ----------------------------------------------------------------- state */

/** Factory lifecycle. `staged` never has spawned members. */
export type FactoryPhase = 'staged' | 'running' | 'halted' | 'delivered' | 'discarded'

/** Sub-state while `staged`. */
export type PlanReviewState = 'awaiting_review' | 'awaiting_feedback'

/** Member lifecycle inside one factory. */
export type MemberStatus =
  | 'staged'
  | 'idle'
  | 'working'
  | 'rework'
  | 'blocked'
  | 'done'
  | 'error'
  | 'removed'

/** Stage lifecycle. */
export type StageStatus = 'pending' | 'active' | 'gate' | 'passed' | 'rejected'

/** One member of one factory. */
export interface MemberState {
  readonly role: string
  /** Durable continuable child session id. Empty until spawned. */
  sessionId?: string
  status: MemberStatus
  /** Stage this member is currently working, when active. */
  currentStage?: string
  /** Resolved LLM route, snapshotted at spawn time. */
  provider?: string
  model?: string
  reasoningEffort?: string
  /** Last start failure, so the captain can see why a member never acquired a session. */
  spawnError?: string
  tokens: number
  startedAt?: number
  endedAt?: number
}

/** One stage instance of one factory. */
export interface StageStateRec {
  readonly id: string
  status: StageStatus
  /** Gate-failure rounds consumed so far. */
  round: number
  /** Dispatch count, for scheduler diagnostics. */
  attempts: number
  startedAt?: number
  endedAt?: number
  /** The most recent gate verdict for this stage. */
  lastGate?: GateResult
}

/** One mailbox message. */
export interface FactoryMessage {
  readonly id: string
  /** `captain` or a role id. */
  readonly from: string
  /** `captain` or a role id. */
  readonly to: string
  readonly content: string
  readonly ts: number
  /** Coarse category, used for cockpit colouring. */
  readonly kind?: MessageKind
  /** Stage this message relates to. */
  readonly stage?: string
  /** Gate round this message relates to. */
  readonly round?: number
  /** Set once the recipient's live inbox accepted it. */
  deliveredAt?: number
  /** Set once the recipient consumed it. */
  readAt?: number
}

export type MessageKind =
  | 'dispatch'
  | 'reject'
  | 'handoff'
  | 'report'
  | 'blocked'
  | 'approval'
  | 'system'

/** One registered artifact. */
export interface ArtifactRecord {
  readonly path: string
  readonly by: string
  readonly stage: string
  readonly bytes: number
  readonly at: number
}

/** The durable factory record — the single source of truth. */
export interface FactoryState {
  /** Short stable id (8 hex chars). Also the on-disk directory name. */
  readonly id: string
  readonly name: string
  /** The user's original brief, plus any clarifications folded in. */
  readonly brief: string
  readonly taskType: string
  readonly pipeline: PipelineId
  /** Session id of the captain agent that owns this factory. */
  readonly captainSessionId: string
  phase: FactoryPhase
  planReviewState?: PlanReviewState
  approvedAt?: number
  /** Set when the router forced a security role that the roster cap must not trim. */
  readonly securityTriggered: boolean
  members: MemberState[]
  stages: StageStateRec[]
  dod: DodState[]
  createdAt: number
  updatedAt: number
  deliveryPath?: string
}

/* -------------------------------------------------------------- snapshot */

/** Compact per-role row for the cockpit roster. */
export interface SnapshotMember {
  readonly role: string
  readonly title: string
  readonly codename: string
  readonly color: string
  readonly duties: string
  readonly tier: RoleTier
  readonly status: MemberStatus
  readonly currentStage?: string
  readonly tokens: number
  readonly sessionId?: string
  readonly spawnError?: string
}

/** Compact per-stage row for the cockpit pipeline bar. */
export interface SnapshotStage {
  readonly id: string
  readonly name: string
  readonly status: StageStatus
  readonly round: number
  readonly roles: readonly string[]
  readonly parallel: boolean
  readonly humanApproval: boolean
  readonly failGoto?: string
  readonly gateType: GateType
}

/** Everything the cockpit panel needs for one factory, in one payload. */
export interface FactorySnapshot {
  readonly id: string
  readonly name: string
  readonly brief: string
  readonly taskType: string
  readonly pipeline: PipelineId
  readonly phase: FactoryPhase
  readonly planReviewState?: PlanReviewState
  readonly securityTriggered: boolean
  readonly members: readonly SnapshotMember[]
  readonly stages: readonly SnapshotStage[]
  readonly dod: readonly DodState[]
  readonly artifacts: readonly ArtifactRecord[]
  readonly feed: readonly FactoryMessage[]
  readonly createdAt: number
  readonly updatedAt: number
}

/* ------------------------------------------------------------ tool result */

/** What `factory_gate` decided. */
export type GateAction = 'advance' | 'reject' | 'escalate' | 'delivered' | 'await_approval'
