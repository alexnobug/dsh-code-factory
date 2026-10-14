/**
 * router.ts — task classification and team assembly (pure functions).
 *
 * Two rules are hard-coded here on purpose, because they are the product:
 *
 * 1. **Iron triangle** — every roster contains `pm` + `qa` + at least one
 *    `*_dev`. If the task-type table forgot one, the router adds it and says so
 *    in `reasoning`.
 * 2. **Security trigger** — a brief hitting 登录/鉴权/用户数据/支付/密码/token/对外
 *    (plus a small synonym set) forces `security_eng` into the roster, and the
 *    security role is **pinned**: the roster cap may never trim it.
 *
 * Roster cap: `maxMembers` (default {@link DEFAULT_MAX_MEMBERS} = 8). Over-cap
 * rosters are trimmed along {@link TRIM_ORDER} — `perf` > `po` > `tech_writer`
 * first, then the specialists whose duty the retained roles can absorb (see
 * `ROLE_FALLBACKS` in `roles.ts`). The mandatory corners are never trimmed, and
 * the last `*_dev` is never trimmed, so a cap below the floor (3, or 4 when the
 * security path is live) is reported as `overCap` instead of silently breaking
 * the triangle.
 *
 * PURITY CONTRACT (hard): no external imports, no Node API, no side effects,
 * deterministic for identical inputs.
 *
 * @module dsh-code-factory/domain/router
 */

import type { PipelineId, TaskTypeDef, TeamDecision } from '../shared/types.js'
import { TASK_TYPES, defaultTaskType, getTaskType } from './task-types.js'
import {
  ROUTER_ROLE_ID,
  SECURITY_ROLE_ID,
  TRIAD_BASE_ROLES,
  canonicalRoleId,
  isDevRoleId,
  isRoleId,
} from './roles.js'

/* --------------------------------------------------------------- consts */

/** Default roster cap (matches `Config.maxMembers` in the plugin manifest). */
export const DEFAULT_MAX_MEMBERS = 8

/** Hard floor: the iron triangle can never be cut below three members. */
export const MIN_TEAM_SIZE = 3

/**
 * Roster floor for a given routing decision: three mandatory corners, plus the
 * security specialist when the security path is live (it is never trimmed).
 */
export function teamFloor(securityTriggered: boolean): number {
  return MIN_TEAM_SIZE + (securityTriggered ? 1 : 0)
}

/** Dev job used when a task type somehow ships without one. */
export const DEFAULT_DEV_ROLE = 'be_dev'

/**
 * Security trigger words. The first seven are the specification's list, in
 * order; the rest are close synonyms that mean the same thing to a reviewer.
 */
export const SECURITY_TRIGGERS: readonly string[] = [
  '登录',
  '鉴权',
  '用户数据',
  '支付',
  '密码',
  'token',
  '对外',
  '认证',
  '授权',
  '权限',
  '越权',
  '隐私',
  '敏感数据',
  '加密',
  '密钥',
  'jwt',
  'oauth',
  'session',
  'signin',
  'signup',
  'password',
  'credit card',
]

/**
 * Trim order when a roster exceeds the cap: left to right, first present wins.
 * Add-on jobs go first (spec: `perf` > `po` > `tech_writer`), then the design
 * specialists whose duty another retained role can absorb, then supporting
 * roles, then the security specialist (unless the trigger pinned it), and only
 * then the implementers — never the last one.
 */
export const TRIM_ORDER: readonly string[] = [
  'perf',
  'po',
  'tech_writer',
  'ui_designer',
  'db_arch',
  'sys_arch',
  'api_designer',
  'reviewer',
  'devops',
  'security_eng',
  'fe_dev',
  'be_dev',
]

/* -------------------------------------------------------------- signals */

/** Whether the brief takes the security path, and which words caused it. */
export interface SecuritySignal {
  readonly triggered: boolean
  readonly hits: readonly string[]
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function matchesTrigger(lowerBrief: string, trigger: string): boolean {
  const needle = trigger.toLowerCase()
  // ASCII-ish triggers use word boundaries so "tokenizer" is not a token hit;
  // CJK triggers can only be matched as substrings.
  if (/^[a-z0-9_ -]+$/.test(needle) && /[a-z]/.test(needle)) {
    return new RegExp(`\\b${escapeRegExp(needle)}\\b`).test(lowerBrief)
  }
  return lowerBrief.includes(needle)
}

/** Scans a brief for the mandatory-security-path triggers. */
export function securitySignal(brief: string): SecuritySignal {
  const lower = (brief ?? '').toLowerCase()
  const hits: string[] = []
  for (const trigger of SECURITY_TRIGGERS) {
    if (matchesTrigger(lower, trigger) && !hits.includes(trigger)) hits.push(trigger)
  }
  return { triggered: hits.length > 0, hits }
}

/* ---------------------------------------------------------- task routing */

/** Keywords of `type` that the brief actually hit, in registry order. */
export function matchedKeywordsFor(brief: string, type: TaskTypeDef): readonly string[] {
  const lower = (brief ?? '').toLowerCase()
  return type.keywords.filter((word) => lower.includes(word.toLowerCase()))
}

/**
 * Classifies a brief. Scoring is "how many of the family's keywords appear";
 * ties go to the family registered first (most expensive pipeline first) and a
 * brief that matches nothing falls back to the cheapest family
 * (`script_tool` / `lightweight`), exactly like the skeleton did.
 */
export function matchTaskType(brief: string): TaskTypeDef {
  const lower = (brief ?? '').toLowerCase()
  let best: TaskTypeDef = defaultTaskType()
  let bestScore = 0
  for (const def of TASK_TYPES) {
    const score = def.keywords.filter((word) => lower.includes(word.toLowerCase())).length
    if (score > bestScore) {
      best = def
      bestScore = score
    }
  }
  return best
}

/** Template a task family runs on. */
export function pipelineFor(taskTypeId: string): PipelineId | undefined {
  return getTaskType(taskTypeId)?.pipeline
}

/* ------------------------------------------------------------ team rules */

/** `true` when the roster satisfies the iron triangle. */
export function hasIronTriangle(team: readonly string[]): boolean {
  const canonical = team.map(canonicalRoleId)
  return (
    TRIAD_BASE_ROLES.every((role) => canonical.includes(role)) &&
    canonical.some((role) => isDevRoleId(role))
  )
}

/** The corners missing from a roster; `[]` means the triangle holds. */
export function triadViolations(team: readonly string[]): readonly string[] {
  const canonical = team.map(canonicalRoleId)
  const missing: string[] = []
  for (const role of TRIAD_BASE_ROLES) {
    if (!canonical.includes(role)) missing.push(role)
  }
  if (!canonical.some((role) => isDevRoleId(role))) missing.push('<one *_dev>')
  return missing
}

/** Result of applying the roster cap. */
export interface TrimResult {
  readonly team: readonly string[]
  /** Roles actually dropped, in drop order. */
  readonly trimmed: readonly string[]
  /** True when the cap is below the mandatory floor and could not be honoured. */
  readonly overCap: boolean
}

/** Canonicalises a roster: known roles only, no router hat, no duplicates. */
export function normaliseRoster(team: readonly string[]): readonly string[] {
  const roster: string[] = []
  for (const role of team) {
    const canonical = canonicalRoleId(role)
    if (canonical === ROUTER_ROLE_ID) continue
    if (!isRoleId(canonical)) continue
    if (!roster.includes(canonical)) roster.push(canonical)
  }
  return roster
}

/** Sanitises the cap coming from tool arguments (the model writes it). */
export function sanitizeCap(maxMembers: number): number {
  if (!Number.isFinite(maxMembers)) return DEFAULT_MAX_MEMBERS
  return Math.max(1, Math.floor(maxMembers))
}

/**
 * Applies the roster cap. `pinned` roles are never dropped, and the last
 * `*_dev` is never dropped either — so a cap below the floor yields
 * `overCap: true` with the floor roster intact rather than a broken triangle.
 */
export function trimToCap(
  team: readonly string[],
  maxMembers: number = DEFAULT_MAX_MEMBERS,
  pinned: readonly string[] = TRIAD_BASE_ROLES,
): TrimResult {
  const cap = sanitizeCap(maxMembers)
  const roster = normaliseRoster(team)
  if (roster.length <= cap) return { team: roster, trimmed: [], overCap: false }

  const pinnedSet = new Set(pinned.map(canonicalRoleId))
  const keep = new Set(roster)
  const trimmed: string[] = []
  const devCount = (): number => [...keep].filter((role) => isDevRoleId(role)).length

  for (const candidate of TRIM_ORDER) {
    if (keep.size <= cap) break
    const role = canonicalRoleId(candidate)
    if (!keep.has(role)) continue
    if (pinnedSet.has(role)) continue
    if (isDevRoleId(role) && devCount() <= 1) continue
    keep.delete(role)
    trimmed.push(role)
  }

  const trimmedRoster = roster.filter((role) => keep.has(role))
  return { team: trimmedRoster, trimmed, overCap: trimmedRoster.length > cap }
}

/* --------------------------------------------------------- team assembly */

/**
 * Routes a brief and assembles its roster: task family → default roster →
 * iron-triangle repair → security pin → cap trim. Pure and deterministic.
 */
export function assembleTeam(brief: string, maxMembers: number = DEFAULT_MAX_MEMBERS): TeamDecision {
  const type = matchTaskType(brief)
  const signal = securitySignal(brief)

  const roster: string[] = []
  const notes: string[] = []
  const add = (role: string): void => {
    const canonical = canonicalRoleId(role)
    if (canonical === ROUTER_ROLE_ID) return
    if (!isRoleId(canonical)) return
    if (!roster.includes(canonical)) roster.push(canonical)
  }

  // Iron triangle: requirement corner first, so `pm` always opens the roster.
  add('pm')
  for (const role of type.team) add(role)
  if (!roster.some((role) => isDevRoleId(role))) {
    add(DEFAULT_DEV_ROLE)
    notes.push(`铁三角补位：${DEFAULT_DEV_ROLE}`)
  }
  add('qa')

  if (signal.triggered) {
    if (!roster.includes(SECURITY_ROLE_ID)) notes.push(`安全触发补位：${SECURITY_ROLE_ID}`)
    add(SECURITY_ROLE_ID)
  }

  const pinned = [...TRIAD_BASE_ROLES]
  if (signal.triggered) pinned.push(SECURITY_ROLE_ID)
  const { team, trimmed, overCap } = trimToCap(roster, maxMembers, pinned)
  if (trimmed.length > 0) notes.push(`裁剪 ${trimmed.join('、')}`)
  const floor = teamFloor(signal.triggered)
  if (overCap) {
    notes.push(`编制上限 ${sanitizeCap(maxMembers)} 低于铁三角地板 ${floor}，已保留强制岗位`)
  }

  const typeHits = matchedKeywordsFor(brief, type)
  const securityHits = signal.hits.filter((hit) => !typeHits.includes(hit))
  const reasoning = [
    `命中 ${type.id}（${typeHits.length > 0 ? typeHits.join('、') : '无关键词，回退默认'}）`,
    signal.triggered
      ? `安全规则触发（${signal.hits.join('、')}）→ ${SECURITY_ROLE_ID} 已加入且不可裁剪`
      : '未触发安全规则',
    `编制 ${team.length}/${roster.length} 人 → 流水线 ${type.pipeline}`,
    ...notes,
  ].join('；')

  return {
    taskType: type.id,
    team,
    pipeline: type.pipeline,
    reasoning,
    matchedKeywords: [...typeHits, ...securityHits],
    securityTriggered: signal.triggered,
  }
}
