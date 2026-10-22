/**
 * Pure projection: the durable `FactoryState` → the cockpit's `FactorySnapshot`.
 *
 * `docs/API-CONTRACTS.md` §7 makes the HTTP route the client's only data channel,
 * so this module owns exactly one job: turn what is on disk into what the panel
 * renders, without touching the filesystem itself.
 *
 * What it adds on top of the state record:
 *  - **Role facts** — `title` / `codename` / `color` / `duties` / `tier` come from
 *    the role registry, not from `factory.json` (a member row only stores its
 *    status, route and counters). Unknown roles fall back to the raw id instead
 *    of being dropped, so a factory written by an older registry still renders.
 *  - **Stage facts** — `name` / `parallel` / `humanApproval` / `gateType` /
 *    `failGoto` come from the pipeline template; the state record only carries
 *    the live status, round and last gate verdict. An unknown stage id (template
 *    changed after the factory was staged) degrades to the id plus the last
 *    gate's own type, or to `UNKNOWN_GATE_TYPE` when there is not even that.
 *  - **Side files** — artifacts and mailbox messages are folded in by the caller
 *    (the route reads them from `FactoryStore`) and bounded here.
 *
 * Ordering contract (the panel renders these arrays verbatim):
 *  - `members`   — roster order, as stored.
 *  - `stages`    — pipeline order, as stored.
 *  - `artifacts` — registration order, oldest first (the panel is an
 *    "ARTIFACTS · 工件登记表" registry, not a newest-first activity feed).
 *  - `feed`      — chronological, oldest first, keeping only the newest
 *    `feedLimit` messages.
 *  - `alerts`    — most urgent first (see `deriveAlerts`); derived, never stored.
 *
 * No I/O, no clock, no randomness: every function here is a pure fold, which is
 * why it can be asserted against fixtures in `scripts/verify.mjs`.
 *
 * @module dsh-code-factory/web/snapshot
 */

import type {
  ArtifactRecord,
  EvolutionView,
  FactoryMessage,
  FactoryPhase,
  FactorySnapshot,
  FactoryState,
  MemberState,
  SnapshotMember,
  SnapshotStage,
  StageStateRec,
} from '../shared/types.js'
import { UNKNOWN_GATE_TYPE } from '../shared/types.js'
import { getStage } from '../domain/pipeline.js'
import { canonicalRoleId, getRole } from '../domain/roles.js'
import { deriveAlerts } from '../domain/alerts.js'
import { selectEvolutionLessons } from '../store/evolution.js'

/** Default size of the projected message feed. */
export const DEFAULT_FEED_LIMIT = 50

/** Hard ceiling for `feedLimit`, so a bad config can never make the poll heavy. */
export const MAX_FEED_LIMIT = 500

/** Max lessons the cockpit evolution panel receives (the full ledger stays on disk). */
export const EVOLUTION_SNAPSHOT_LIMIT = 12

/** The side files the route reads and this module folds in. */
export interface SnapshotSources {
  /** `artifacts.json` contents, any order (sorted here). */
  readonly artifacts?: readonly ArtifactRecord[]
  /** Every mailbox message, any order (sorted here). */
  readonly feed?: readonly FactoryMessage[]
  /** How many of the newest messages to keep. Defaults to {@link DEFAULT_FEED_LIMIT}. */
  readonly feedLimit?: number
  /**
   * The workspace evolution ledger. **Absent means "no ledger read"** — the
   * snapshot then omits `evolution` instead of fabricating an empty view (the
   * client distinguishes "not read" from "no lessons ever").
   */
  readonly evolution?: EvolutionView
}

/**
 * One row of the parameterless index response.
 *
 * Deliberately the smallest useful shape (§7.3: the panel polls once a second):
 * identity, human name, routing facts and the freshness stamp the client sorts
 * on. No members, no messages, no artifacts.
 */
export interface FactoryIndexEntry {
  readonly id: string
  readonly name: string
  readonly taskType: string
  readonly phase: FactoryPhase
  readonly updatedAt: number
}

/**
 * Minimal input an index row can be built from.
 *
 * Both `FactoryState` (a freshly loaded record) and `FactorySummary` (a listing
 * row) satisfy this structurally, so the index needs no extra disk reads.
 */
export interface FactoryIndexSource {
  readonly id: string
  readonly name: string
  readonly taskType: string
  readonly phase: FactoryPhase
  readonly updatedAt: number
}

/**
 * Project one durable factory record into the cockpit payload.
 *
 * @param state - the record read from `factory.json`.
 * @param sources - artifacts and messages read from the factory directory.
 * @returns the snapshot the panel polls for.
 */
export function buildFactorySnapshot(state: FactoryState, sources: SnapshotSources = {}): FactorySnapshot {
  let snapshot: FactorySnapshot = {
    id: state.id,
    name: state.name,
    brief: state.brief,
    taskType: state.taskType,
    pipeline: state.pipeline,
    phase: state.phase,
    securityTriggered: state.securityTriggered,
    members: state.members.map(toSnapshotMember),
    stages: state.stages.map((stage) => toSnapshotStage(state.pipeline, stage)),
    dod: state.dod.map((item) => ({
      id: item.id,
      label: item.label,
      ok: item.ok,
      ...(item.status === undefined ? {} : { status: item.status }),
      ...(item.evidence === undefined ? {} : { evidence: item.evidence }),
    })),
    artifacts: sortArtifacts(sources.artifacts ?? []),
    feed: takeNewestMessages(sources.feed ?? [], sources.feedLimit ?? DEFAULT_FEED_LIMIT),
    alerts: deriveAlerts(state),
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
  }
  if (state.planReviewState !== undefined) {
    snapshot = { ...snapshot, planReviewState: state.planReviewState }
  }
  if (sources.evolution !== undefined) {
    // The ledger is workspace-wide; the panel only receives the lessons that are
    // relevant HERE (this roster's roles + globally recurring mistakes). `stats`
    // stays the full-ledger roll-up so the panel can say "N in the workspace".
    snapshot = {
      ...snapshot,
      evolution: {
        stats: sources.evolution.stats,
        lessons: selectEvolutionLessons(sources.evolution.lessons, {
          roles: state.members.map((member) => canonicalRoleId(member.role)),
          limit: EVOLUTION_SNAPSHOT_LIMIT,
        }),
      },
    }
  }
  return snapshot
}

/**
 * One index row from a loaded record or a listing row.
 *
 * @param source - anything carrying identity, name, routing and freshness.
 * @returns the summary row.
 */
export function buildFactoryIndexEntry(source: FactoryIndexSource): FactoryIndexEntry {
  return {
    id: source.id,
    name: source.name,
    taskType: source.taskType,
    phase: source.phase,
    updatedAt: source.updatedAt,
  }
}

/**
 * The whole index: deduplicated by factory id (a factory visible through two
 * workspaces is reported once, keeping its freshest stamp) and ordered by
 * `updatedAt` descending — the order the header picker expects.
 *
 * @param sources - every known factory, from every discovered workspace.
 * @returns the sorted index rows.
 */
export function buildFactoryIndex(sources: readonly FactoryIndexSource[]): FactoryIndexEntry[] {
  const byId = new Map<string, FactoryIndexEntry>()
  for (const source of sources) {
    const entry = buildFactoryIndexEntry(source)
    const previous = byId.get(entry.id)
    if (previous === undefined || previous.updatedAt < entry.updatedAt) byId.set(entry.id, entry)
  }
  return [...byId.values()].sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id))
}

/* --------------------------------------------------------------- members */

/**
 * One roster row, enriched with the registry's presentation metadata.
 *
 * Every registry lookup is optional: an unknown role keeps its id as the title
 * and an empty swatch, which the panel renders as an unclassified chip.
 */
function toSnapshotMember(member: MemberState): SnapshotMember {
  const role = getRole(member.role)
  const snapshot: SnapshotMember = {
    role: member.role,
    title: role?.title ?? member.role,
    codename: role?.codename ?? member.role.toUpperCase(),
    color: role?.color ?? '',
    duties: role?.duties ?? '',
    tier: role?.tier ?? 'chat',
    status: member.status,
    tokens: Number.isFinite(member.tokens) ? member.tokens : 0,
  }
  const currentStage = member.currentStage
  const sessionId = member.sessionId
  const spawnError = member.spawnError
  if (currentStage === undefined && sessionId === undefined && spawnError === undefined) return snapshot
  return {
    ...snapshot,
    ...(currentStage === undefined ? {} : { currentStage }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(spawnError === undefined ? {} : { spawnError }),
  }
}

/* ---------------------------------------------------------------- stages */

/**
 * One pipeline row: the live status from the state record, the template facts
 * from the pipeline registry.
 */
function toSnapshotStage(pipeline: string, stage: StageStateRec): SnapshotStage {
  const template = getStage(pipeline, stage.id)
  const snapshot: SnapshotStage = {
    id: stage.id,
    name: template?.name ?? stage.id,
    status: stage.status,
    round: Number.isFinite(stage.round) ? stage.round : 0,
    roles: template?.roles ?? [],
    parallel: template?.parallel === true,
    humanApproval: template?.humanApproval === true,
    // A stage whose template disappeared still reports the gate it last ran;
    // with neither source there is nothing to report but the unknown marker —
    // `'checklist'` here would name a rule the record never contained.
    gateType: template?.gate.type ?? stage.lastGate?.type ?? UNKNOWN_GATE_TYPE,
  }
  const failGoto = template?.failGoto
  if (failGoto === undefined) return snapshot
  return { ...snapshot, failGoto }
}

/* ------------------------------------------------------------- side files */

/** Registration order, oldest first; a stable copy so callers cannot mutate ours. */
function sortArtifacts(artifacts: readonly ArtifactRecord[]): ArtifactRecord[] {
  return [...artifacts].sort((left, right) => left.at - right.at || left.path.localeCompare(right.path))
}

/** Chronological order, keeping the newest `limit` messages (oldest first). */
function takeNewestMessages(feed: readonly FactoryMessage[], limit: number): FactoryMessage[] {
  const bounded = Number.isFinite(limit) ? Math.max(0, Math.min(Math.trunc(limit), MAX_FEED_LIMIT)) : DEFAULT_FEED_LIMIT
  if (bounded === 0) return []
  const ordered = [...feed].sort((left, right) => left.ts - right.ts)
  return ordered.length <= bounded ? ordered : ordered.slice(ordered.length - bounded)
}
