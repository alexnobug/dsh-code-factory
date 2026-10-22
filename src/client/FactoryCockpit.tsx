/**
 * Code Factory cockpit — the full-width `main` panel, its sidebar entry icon,
 * and the per-turn summary card.
 *
 * Layout: the prototype's three columns (ROSTER / PIPELINE + WORK OUTPUT /
 * the always-on details column: live feed, artifacts, DoD, and the evolution
 * ledger when the snapshot carries one) projected onto real data. Everything on
 * screen is a projection of one `FactorySnapshot` read from the host route;
 * nothing is simulated. The prototype's 1x/2x/4x speed control is deliberately
 * absent — real members execute at exactly one speed.
 *
 * Roles are drawn, not illustrated: every avatar is a deterministic inline SVG
 * (palette swatch + codename glyph + hashed ornament), so the panel needs no
 * image assets and no network at all.
 *
 * WORK OUTPUT shows the selected role's **actual collaboration messages**
 * (dispatch / rejection / handoff / report) rather than a pre-written script;
 * when the role is mid-work the last line carries the prototype's typing
 * cursor.
 *
 * Degradation: with no factory on the host the panel renders the header strip
 * plus a waiting empty state, and it keeps showing the last snapshot while the
 * host restarts instead of blanking out.
 *
 * @module dsh-code-factory/client/FactoryCockpit
 */

import { useMemo, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
// Type-only: the framework's props-composition helpers. Erased at build time,
// so `@deepseek-ai/dsh-client-ui-slots` never enters the bundle's require list.
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  DodState,
  DodStatus,
  FactorySnapshot,
  LessonRecord,
  MemberStatus,
  MessageKind,
  SnapshotAlert,
  SnapshotMember,
  SnapshotStage,
} from '../shared/types.js'
import { UNKNOWN_GATE_TYPE } from '../shared/types.js'
import type { FactoryStateFeed, PollTarget } from './api.js'
import { UNKNOWN_ENDPOINT, currentSessionId, useFactoryState, useNow } from './api.js'
import type { CodeFactoryTranslate } from './locales.js'
import {
  ALERT_SEVERITY_COLOR,
  FEED_KIND_COLOR,
  LINK_COLOR,
  MEMBER_STATUS_COLOR,
  PHASE_COLOR,
  PULSING_MEMBER_STATUS,
  STAGE_STATUS_COLOR,
  TOKEN,
  roleInk,
  roleSwatch,
  wash,
} from './styles.js'

/* ------------------------------------------------------------------ props */

/** The business face `apply()` injects into every cockpit registration. */
export interface FactoryInjectedProps {
  /** Host projection route, defaulted from `api.ts`. */
  readonly route: string
  /** Polling cadence in ms. */
  readonly pollMs: number
  /** Select this plugin's `main` panel. */
  readonly openCockpit: () => void
}

/**
 * Registered components declare their props with the framework's own
 * composition helpers, exactly as the shipped slot occupants do: the runtime
 * share for the slot's kind and scope ({@link PropsRuntime}, which carries the
 * owner share and the standard hooks), the `codeFactory` dictionary seat
 * ({@link PropsLocale}), and this plugin's injected face
 * ({@link InjectFace}). Declaring the composition rather than a hand-rolled
 * interface is what makes `register()` check the component against the same
 * `SlotMap` entry it dispatches on.
 */

/** Full props of the `main` cockpit panel. */
export type FactoryCockpitProps = PropsRuntime<'main'> & PropsLocale<'codeFactory'> & InjectFace<FactoryInjectedProps>

/**
 * Full props of the `sidebar.panellist` entry.
 *
 * The sidebar owns the row button and supplies its icon share
 * (`SidebarPanelIconOwnerProps`: requested edge `size` and whether the panel is
 * `active`), which arrives through {@link PropsRuntime}.
 */
export type FactorySidebarEntryProps = PropsRuntime<'sidebar.panellist'> &
  PropsLocale<'codeFactory'> &
  InjectFace<FactoryInjectedProps>

/**
 * Full props of the `conversation.chat.turnTail` summary card.
 *
 * The turn owner share (`turn`, `seq`, `openFile`) and the session-scope
 * standard seat (`sessionId`, merged by `@deepseek-ai/dsh-client-ui-session`)
 * both arrive through {@link PropsRuntime}; only `sessionId` is read, and only
 * to scope the poll to this conversation's factory.
 */
export type FactoryTurnCardProps = PropsRuntime<'conversation.chat.turnTail'> &
  PropsLocale<'codeFactory'> &
  InjectFace<FactoryInjectedProps>

/* ----------------------------------------------------------------- icons */

function IconRadar(): ReactNode {
  return (
    <svg width="26" height="26" viewBox="0 0 26 26" aria-hidden="true" style={{ color: TOKEN.brand, flex: 'none' }}>
      <circle cx="13" cy="13" r="11" fill="none" stroke="currentColor" strokeOpacity="0.35" strokeWidth="1.2" />
      <circle cx="13" cy="13" r="6.5" fill="none" stroke="currentColor" strokeOpacity="0.55" strokeWidth="1" />
      <line className="cf-sweep" x1="13" y1="13" x2="13" y2="3" stroke="currentColor" strokeWidth="1.5" />
      <circle cx="13" cy="13" r="2" fill="currentColor" />
    </svg>
  )
}

function IconGrid({ size }: { readonly size: number }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
      <rect x="1.5" y="1.5" width="5" height="5" rx="1" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <rect x="9.5" y="1.5" width="5" height="5" rx="1" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <rect x="1.5" y="9.5" width="5" height="5" rx="1" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <rect x="9.5" y="9.5" width="5" height="5" rx="1" fill="currentColor" fillOpacity="0.55" />
    </svg>
  )
}

function IconBranch(): ReactNode {
  return (
    <svg width="10" height="10" viewBox="0 0 12 12" aria-hidden="true" style={{ flex: 'none' }}>
      <circle cx="3" cy="2.5" r="1.4" fill="none" stroke="currentColor" strokeWidth="1.1" />
      <circle cx="9" cy="2.5" r="1.4" fill="none" stroke="currentColor" strokeWidth="1.1" />
      <circle cx="6" cy="9.5" r="1.4" fill="none" stroke="currentColor" strokeWidth="1.1" />
      <path d="M3 3.9v1.6a2 2 0 0 0 2 2h2a2 2 0 0 0 2-2V3.9" fill="none" stroke="currentColor" strokeWidth="1.1" />
    </svg>
  )
}

function IconShield(): ReactNode {
  return (
    <svg width="10" height="10" viewBox="0 0 12 12" aria-hidden="true" style={{ flex: 'none' }}>
      <path d="M6 1.2 10 2.7v3.4c0 2.3-1.7 4.1-4 4.7-2.3-.6-4-2.4-4-4.7V2.7z" fill="none" stroke="currentColor" strokeWidth="1.1" />
    </svg>
  )
}

function IconCheck(): ReactNode {
  return (
    <svg width="10" height="10" viewBox="0 0 12 12" aria-hidden="true" style={{ flex: 'none' }}>
      <path d="M2 6.4 4.6 9 10 3.4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
}

function IconCross(): ReactNode {
  return (
    <svg width="10" height="10" viewBox="0 0 12 12" aria-hidden="true" style={{ flex: 'none' }}>
      <path d="M3 3l6 6M9 3l-6 6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
}

function IconDoc(): ReactNode {
  return (
    <svg width="13" height="13" viewBox="0 0 14 14" aria-hidden="true" style={{ flex: 'none', color: TOKEN.brand }}>
      <path d="M3 1.4h5l3 3v8.2H3z" fill="none" stroke="currentColor" strokeWidth="1.2" />
      <path d="M8 1.6v3h3" fill="none" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  )
}

function IconRefresh(): ReactNode {
  return (
    <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true" style={{ flex: 'none' }}>
      <path d="M10 6a4 4 0 1 1-1.3-2.9" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <path d="M10 1.6V4H7.6" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  )
}

/* -------------------------------------------------------------- utilities */

/** Dispatch priority for auto-selecting the role whose output is most useful. */
const MEMBER_RANK: Readonly<Record<MemberStatus, number>> = {
  working: 0,
  rework: 1,
  blocked: 2,
  error: 3,
  idle: 4,
  staged: 5,
  done: 6,
  removed: 7,
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value)
}

/** 24-hour wall clock, locale-independent. */
function formatClock(ts: number): string {
  const date = new Date(ts)
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

/** `12.4K` above a thousand, plain digits below. */
function formatTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  return value >= 1000 ? `${(value / 1000).toFixed(1)}K` : String(Math.round(value))
}

/** Coarse byte size for the artifact rows. */
function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0 B'
  if (value < 1024) return `${Math.round(value)} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / (1024 * 1024)).toFixed(1)} MB`
}

/** `42s` / `3m 12s` / `1h 04m`. */
function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s'
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${pad2(seconds % 60)}s`
  return `${Math.floor(minutes / 60)}h ${pad2(minutes % 60)}m`
}

interface Aggregate {
  readonly tokens: number
  readonly artifacts: number
  readonly dodPassed: number
  readonly dodTotal: number
  readonly stagesPassed: number
  readonly stagesTotal: number
  readonly activeMembers: number
  readonly totalMembers: number
  readonly overall: number
  readonly elapsedMs: number
}

/**
 * Verdict of one DoD row.
 *
 * A row persisted before `status` existed carries only `ok`, which cannot tell
 * a skipped audit from a passed one — `ok` is all we have for those.
 */
function dodVerdict(item: DodState): DodStatus {
  return item.status ?? (item.ok ? 'passed' : 'failed')
}

/** One pass over the snapshot for everything the header and meters show. */
function aggregate(snapshot: FactorySnapshot, now: number): Aggregate {
  let tokens = 0
  let activeMembers = 0
  for (const member of snapshot.members) {
    tokens += member.tokens || 0
    if (member.status === 'working' || member.status === 'rework') activeMembers += 1
  }
  let units = 0
  let stagesPassed = 0
  for (const stage of snapshot.stages) {
    if (stage.status === 'passed') {
      stagesPassed += 1
      units += 1
    } else if (stage.status === 'active' || stage.status === 'gate') {
      units += 0.5
    }
  }
  const stagesTotal = snapshot.stages.length
  const dodPassed = snapshot.dod.filter(item => dodVerdict(item) === 'passed').length
  const settled = snapshot.phase === 'delivered' || snapshot.phase === 'discarded'
  const overall = snapshot.phase === 'delivered' ? 100 : stagesTotal > 0 ? Math.round((units / stagesTotal) * 100) : 0
  const start = snapshot.createdAt || now
  const end = settled ? snapshot.updatedAt || now : now
  return {
    tokens,
    artifacts: snapshot.artifacts.length,
    dodPassed,
    dodTotal: snapshot.dod.length,
    stagesPassed,
    stagesTotal,
    activeMembers,
    totalMembers: snapshot.members.length,
    overall,
    elapsedMs: Math.max(0, end - start),
  }
}

/** Auto-selection: whoever the pipeline is actually blocked on, most urgent first. */
function pickMember(members: readonly SnapshotMember[]): SnapshotMember | undefined {
  let best: SnapshotMember | undefined
  for (const member of members) {
    if (member.status === 'removed') continue
    if (!best || MEMBER_RANK[member.status] < MEMBER_RANK[best.status]) best = member
  }
  return best
}

interface RoleView {
  readonly id: string
  readonly title: string
  readonly codename: string
  readonly swatch: string
  /** Why this view is degraded, for a `title` tooltip. Absent when resolved. */
  readonly hint?: string
}

/** Resolve any role id (member, captain, or unknown sender) into chip-ready parts. */
function roleView(snapshot: FactorySnapshot, roleId: string, t: CodeFactoryTranslate): RoleView {
  const member = snapshot.members.find(item => item.role === roleId)
  if (member) {
    return { id: roleId, title: member.title, codename: member.codename, swatch: roleSwatch(member.role, member.color) }
  }
  // An endpoint the parser could not read is not a party: it gets a neutral
  // swatch and its own label instead of a role swatch and a name it never had.
  if (roleId === UNKNOWN_ENDPOINT) {
    return {
      id: roleId,
      title: t('feed.endpoint.unparsed'),
      codename: '???',
      swatch: TOKEN.labelSecondary,
      hint: t('feed.endpoint.unparsedHint'),
    }
  }
  // Captains are parties of the factory but never roster members, so no host
  // colour exists for them; the brand token is the one colour the panel already
  // gives the captain (and what their avatar is required to wear).
  const title = roleId === 'captain' ? t('role.captain') : roleId === 'system' ? t('feed.kind.system') : roleId
  return {
    id: roleId,
    title,
    codename: roleId.slice(0, 3).toUpperCase(),
    swatch: roleId === 'captain' ? TOKEN.brand : roleSwatch(roleId),
  }
}

function stageName(snapshot: FactorySnapshot, stageId: string | undefined): string | undefined {
  if (!stageId) return undefined
  return snapshot.stages.find(stage => stage.id === stageId)?.name ?? stageId
}

/* --------------------------------------------------------------- avatars */

/**
 * Every role is drawn, not shipped.
 *
 * The cockpit must add an avatar to the roster, the work-output header, and
 * every feed row without adding an asset pipeline: no images, no network, no
 * dependency. So a role is a deterministic inline SVG — its palette swatch is
 * the ring and plate, its codename is the glyph, and a hash of the role id
 * picks one of four fixed ornaments. The hash keeps a role recognisable: the
 * same `security_eng` reads the same in the roster and in the feed.
 *
 * Sizes are the three the layout actually uses (18 roster/feed, 24 lessons,
 * 32 work header), not an arbitrary scale.
 */
type RoleAvatarSize = 18 | 24 | 32

/** Stable, non-cryptographic hash: identity of the drawing, not a secret. */
function avatarSeed(role: string): number {
  let hash = 0
  for (let index = 0; index < role.length; index += 1) {
    hash = (hash * 31 + role.charCodeAt(index)) | 0
  }
  return Math.abs(hash)
}

/**
 * The glyph: two codename letters (`PM`, `FE`, `QA`), or one when the codename
 * is a single character. Punctuation is stripped so `???` (an unparsed
 * endpoint) still yields a readable mark instead of an empty plate.
 */
function avatarGlyph(codename: string): string {
  const letters = codename.replace(/[^0-9A-Za-z]/g, '')
  return letters.length >= 2 ? letters.slice(0, 2).toUpperCase() : (letters.toUpperCase() || '?')
}

/** One of four fixed ornaments, chosen by {@link avatarSeed}. */
function AvatarOrnament({ seed, color }: { readonly seed: number; readonly color: string }): ReactNode {
  switch (seed % 4) {
    case 0:
      return (
        <>
          <circle cx="16" cy="16" r="11" fill="none" stroke={color} strokeOpacity="0.32" strokeWidth="1" strokeDasharray="2 3" />
          <circle cx="16" cy="5.4" r="1.3" fill={color} opacity="0.5" />
          <circle cx="16" cy="26.6" r="1.3" fill={color} opacity="0.5" />
        </>
      )
    case 1:
      return (
        <>
          <path d="M7 22.5 16 9.5l9 13" fill="none" stroke={color} strokeOpacity="0.3" strokeWidth="1.2" strokeLinecap="round" />
          <circle cx="16" cy="9.5" r="1.5" fill={color} opacity="0.45" />
        </>
      )
    case 2:
      return (
        <>
          <path d="M8.5 24 24 8.5M8.5 16 16 8.5M16 24 24 16" fill="none" stroke={color} strokeOpacity="0.26" strokeWidth="1.1" strokeLinecap="round" />
        </>
      )
    default:
      return (
        <>
          <path d="M16 5.8 26 16 16 26.2 6 16z" fill="none" stroke={color} strokeOpacity="0.28" strokeWidth="1.1" strokeLinejoin="round" />
        </>
      )
  }
}

/**
 * One role avatar (inline SVG).
 *
 * Colour rules follow the panel's theme contract: the ring/plate come from the
 * role swatch (a host colour or the prototype palette) and a `wash()` of it,
 * and the glyph uses `roleInk()` through `currentColor` — so an engine without
 * `color-mix()` falls back to the inherited label colour instead of drawing an
 * invisible letter. No status token is used, because a role colour is
 * decoration and must never read as a status.
 *
 * @param props - role id (stable seed), swatch, codename glyph, display title, edge size.
 * @returns the avatar markup, hidden from assistive tech because every call
 *   site already renders the role's name next to it.
 */
export function RoleAvatar({
  role,
  swatch,
  codename,
  title,
  size = 24,
}: {
  readonly role: string
  readonly swatch: string
  readonly codename: string
  readonly title: string
  readonly size?: RoleAvatarSize
}): ReactNode {
  const glyph = avatarGlyph(codename)
  return (
    <svg
      className="cf-avatar"
      width={size}
      height={size}
      viewBox="0 0 32 32"
      aria-hidden="true"
      focusable="false"
    >
      <title>{title}</title>
      <circle cx="16" cy="16" r="15" fill={wash(swatch, 14)} stroke={swatch} strokeOpacity="0.72" strokeWidth="1.5" />
      <AvatarOrnament seed={avatarSeed(role)} color={swatch} />
      <text
        x="16"
        y="16.5"
        textAnchor="middle"
        dominantBaseline="middle"
        fontSize={glyph.length > 1 ? 11 : 14}
        fontWeight="700"
        letterSpacing="0.4"
        fill="currentColor"
        style={{ color: roleInk(swatch) }}
      >
        {glyph}
      </text>
    </svg>
  )
}

/* ------------------------------------------------------------ small parts */

function Led({ color, pulse }: { readonly color: string; readonly pulse: boolean }): ReactNode {
  return <span className={pulse ? 'cf-led cf-led-pulse' : 'cf-led'} style={{ color }} aria-hidden="true" />
}

function EmptyBlock({
  title,
  body,
  action,
  wide,
}: {
  readonly title: string
  readonly body?: string
  readonly action?: ReactNode
  readonly wide?: boolean
}): ReactNode {
  return (
    <div className={wide ? 'cf-empty cf-empty-wide' : 'cf-empty'}>
      <div className="cf-empty-title cf-mono">{title}</div>
      {body ? <div className="cf-empty-body">{body}</div> : null}
      {action ? <div style={{ marginTop: 12 }}>{action}</div> : null}
    </div>
  )
}

interface MessageRowProps {
  readonly snapshot: FactorySnapshot
  readonly t: CodeFactoryTranslate
  readonly message: {
    readonly id: string
    readonly from: string
    readonly to: string
    readonly content: string
    readonly ts: number
    readonly kind?: MessageKind
    readonly stage?: string
    readonly round?: number
  }
  readonly caret: boolean
}

function MessageRow({ snapshot, t, message, caret }: MessageRowProps): ReactNode {
  const kind: MessageKind = message.kind ?? 'system'
  const from = roleView(snapshot, message.from, t)
  const to = roleView(snapshot, message.to, t)
  const stage = stageName(snapshot, message.stage)
  const isCommand = /^\s*\$/.test(message.content)
  const meta: CSSProperties = { borderLeftColor: FEED_KIND_COLOR[kind] }
  return (
    <div className="cf-msg" style={meta}>
      <div className="cf-msg-meta cf-mono">
        <span>{formatClock(message.ts)}</span>
        <span className="cf-msg-sender" title={from.hint}>
          <RoleAvatar role={message.from} swatch={from.swatch} codename={from.codename} title={from.title} size={18} />
          <span style={{ color: roleInk(from.swatch) }}>{from.title}</span>
        </span>
        <span aria-hidden="true">→</span>
        <span style={{ color: roleInk(to.swatch) }} title={to.hint}>{to.title}</span>
        <span className="cf-chip" style={{ color: FEED_KIND_COLOR[kind], borderColor: wash(FEED_KIND_COLOR[kind], 40) }}>
          {t(`feed.kind.${kind}`)}
        </span>
        {stage ? <span>{t('feed.stage', { stage })}</span> : null}
        {message.round ? <span>{t('feed.round', { round: message.round })}</span> : null}
      </div>
      <div
        className={caret ? 'cf-msg-body cf-cursor' : 'cf-msg-body'}
        style={isCommand ? { color: TOKEN.brand, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' } : undefined}
      >
        {message.content}
      </div>
    </div>
  )
}

function StageChip({ stage, t }: { readonly stage: SnapshotStage; readonly t: CodeFactoryTranslate }): ReactNode {
  const color = STAGE_STATUS_COLOR[stage.status]
  const style: CSSProperties = {
    color,
    borderColor: wash(color, 50),
    background: wash(color, stage.status === 'pending' ? 4 : 12),
  }
  return (
    <div className="cf-stage cf-mono" style={style} title={`${stage.name} · ${t(`stage.status.${stage.status}`)}`}>
      {stage.status === 'active' ? <Led color={color} pulse /> : null}
      {stage.status === 'gate' ? <Led color={color} pulse /> : null}
      {stage.status === 'passed' ? <IconCheck /> : null}
      {stage.status === 'rejected' ? <IconCross /> : null}
      <span className="cf-stage-name">{stage.name}</span>
      {stage.parallel ? <IconBranch /> : null}
      {stage.humanApproval ? <IconShield /> : null}
      {stage.round > 0 ? <span style={{ opacity: 0.85 }}>{t('work.round', { round: stage.round })}</span> : null}
      {/* No resolvable gate type: say so in a neutral chip rather than let a
          guessed type pass for the rule this stage runs. */}
      {stage.gateType === UNKNOWN_GATE_TYPE ? (
        <span className="cf-chip" style={{ color: TOKEN.labelSecondary }} title={t('pipeline.gate.unknownHint')}>
          {t('pipeline.gate.unknown')}
        </span>
      ) : null}
    </div>
  )
}

function PipelineConnector({ previous }: { readonly previous: SnapshotStage }): ReactNode {
  const live = previous.status === 'active' || previous.status === 'gate'
  const stroke = previous.status === 'active' ? TOKEN.brand : previous.status === 'passed' ? TOKEN.success : TOKEN.borderL1
  return (
    <svg className="cf-conn" width="22" height="10" aria-hidden="true">
      <line
        className={live ? 'cf-flow' : undefined}
        x1="0"
        y1="5"
        x2="22"
        y2="5"
        stroke={stroke}
        strokeWidth="1.2"
      />
    </svg>
  )
}

/* ----------------------------------------------------------------- alerts */

/**
 * How many alert rows the strip shows before the rest collapse into a count.
 *
 * Three is the most that fits above the columns without pushing the pipeline
 * they are about out of the panel; the remainder is counted rather than dropped,
 * so "more than three" stays visible.
 */
const ALERT_LIMIT = 3

/**
 * The panel's one "a human is needed" surface: the snapshot's alerts, most
 * urgent first, as a strip spanning the full width above the three columns.
 *
 * The host exposes no notification API, so this strip *is* the notification:
 * severity drives the colour, the clearing step is prefixed with an arrow, and
 * the whole thing is `null` — not an empty box — when the factory is green.
 *
 * @param props - translation seat and the alerts to render, already ordered.
 * @returns the strip, or `null` when there is nothing to raise.
 */
function AlertStrip({
  t,
  alerts,
}: {
  readonly t: CodeFactoryTranslate
  readonly alerts: readonly SnapshotAlert[]
}): ReactNode {
  if (alerts.length === 0) return null
  const shown = alerts.slice(0, ALERT_LIMIT)
  const hidden = alerts.length - shown.length
  return (
    <div className="cf-alerts" role="alert" aria-label={t('alert.aria')}>
      {shown.map(alert => {
        const color = ALERT_SEVERITY_COLOR[alert.severity]
        // One chip: the stage the alert is about, or the role when it names none.
        const chip = alert.stage ?? alert.role
        return (
          <div key={alert.id} className="cf-alert" style={{ color, borderColor: wash(color, 40), background: wash(color, 12) }}>
            <span className="cf-alert-title">{alert.title}</span>
            {alert.detail ? <span className="cf-alert-detail cf-mono">{alert.detail}</span> : null}
            {alert.next ? <span className="cf-alert-next">{`→ ${alert.next}`}</span> : null}
            {chip ? <span className="cf-alert-chip cf-mono">{chip}</span> : null}
          </div>
        )
      })}
      {hidden > 0 ? <div className="cf-alert-more cf-mono">{t('alert.more', { count: hidden })}</div> : null}
    </div>
  )
}

/* ------------------------------------------------------------ evolution */

/**
 * How many lessons the right column shows.
 *
 * The host projection is already scoped to this factory's roster and its
 * hottest mistakes; six is what fits beside the other always-on sections
 * without turning the cockpit into a copy of the whole ledger archive.
 */
const EVOLUTION_LESSON_LIMIT = 6

/**
 * One cross-task lesson: who owns the fix, where it happened, how often, and
 * whether a later round resolved it. The lesson text is the actionable half,
 * kept to one ellipsised line; the full text is the row's tooltip.
 *
 * @param props - the surrounding snapshot (role/stage resolution), `t`, and the lesson.
 * @returns the lesson card.
 */
function LessonCard({
  snapshot,
  t,
  lesson,
}: {
  readonly snapshot: FactorySnapshot
  readonly t: CodeFactoryTranslate
  readonly lesson: LessonRecord
}): ReactNode {
  const owner = roleView(snapshot, lesson.role, t)
  const stage = lesson.stageName || stageName(snapshot, lesson.stage) || lesson.stage
  const resolved = lesson.resolvedAt !== undefined
  return (
    <div className={resolved ? 'cf-card cf-lesson cf-lesson-resolved' : 'cf-card cf-lesson'}>
      <RoleAvatar role={lesson.role} swatch={owner.swatch} codename={owner.codename} title={owner.title} size={24} />
      <div className="cf-card-main">
        <div className="cf-lesson-meta cf-mono">
          <span style={{ color: roleInk(owner.swatch) }}>{owner.title}</span>
          <span className="cf-ellipsis" title={t('feed.stage', { stage })}>
            {t('feed.stage', { stage })}
          </span>
          <span
            className={lesson.count > 1 ? 'cf-lesson-count cf-mono' : 'cf-lesson-count cf-lesson-count-once cf-mono'}
            title={t('evolution.countHint', { count: lesson.count })}
          >
            {t('evolution.count', { count: lesson.count })}
          </span>
          {resolved ? (
            <span className="cf-chip cf-lesson-ok cf-mono">
              <IconCheck />
              {t('evolution.resolved')}
            </span>
          ) : null}
        </div>
        <div className="cf-card-name cf-ellipsis" title={lesson.text}>
          {lesson.text}
        </div>
      </div>
    </div>
  )
}

/**
 * "Evolution · cross-task lessons": the ledger roll-up plus the hottest lessons,
 * rendered only when the snapshot carries a readable projection.
 *
 * A workspace with an empty ledger is a legitimate state (the factory is the
 * first task), so the section still renders and says so; an empty *view* over a
 * non-empty ledger is a second, different state and gets its own copy. What is
 * *not* shown is a section built from a projection the parser rejected — that
 * is `undefined`, and the whole block disappears rather than inventing zero
 * lessons.
 *
 * @param props - the snapshot whose `evolution` field is projected, plus `t`.
 * @returns the section, or `null` when the snapshot carries no evolution view.
 */
function EvolutionSection({
  snapshot,
  t,
}: {
  readonly snapshot: FactorySnapshot
  readonly t: CodeFactoryTranslate
}): ReactNode {
  const evolution = snapshot.evolution
  if (!evolution) return null
  const shown = evolution.lessons.slice(0, EVOLUTION_LESSON_LIMIT)
  const hidden = evolution.lessons.length - shown.length
  // Two different silences: a ledger with nothing in it, and an empty view over
  // a ledger that does have lessons. The copy must not say "no lessons at all"
  // right next to "总教训 4", so the filtered case names the workspace total.
  const filtered = shown.length === 0 && evolution.stats.total > 0
  return (
    <section className="cf-right-section" aria-label={t('section.evolution')}>
      <div className="cf-right-head cf-mono">
        <span className="cf-col-title">{t('section.evolution')}</span>
        <span className="cf-col-note">{t('section.evolutionNote', { count: evolution.lessons.length })}</span>
      </div>
      <div className="cf-pad">
        <div className="cf-evo-stats cf-mono">
          <span className="cf-evo-stat">{t('evolution.stat.total', { count: evolution.stats.total })}</span>
          <span className="cf-evo-stat cf-evo-stat-recurring">
            {t('evolution.stat.recurring', { count: evolution.stats.recurring })}
          </span>
          <span className="cf-evo-stat cf-evo-stat-resolved">
            {t('evolution.stat.resolved', { count: evolution.stats.resolved })}
          </span>
        </div>
        {shown.length === 0 ? (
          <div className="cf-evo-empty">
            <div className="cf-evo-empty-title">
              {filtered ? t('evolution.emptyFiltered', { total: evolution.stats.total }) : t('evolution.empty')}
            </div>
            <div className="cf-evo-empty-body">
              {filtered ? t('evolution.emptyFilteredBody') : t('evolution.emptyBody')}
            </div>
          </div>
        ) : (
          <>
            {shown.map(lesson => (
              <LessonCard key={lesson.id} snapshot={snapshot} t={t} lesson={lesson} />
            ))}
            {hidden > 0 ? <div className="cf-evo-more cf-mono">{t('evolution.more', { count: hidden })}</div> : null}
          </>
        )}
      </div>
    </section>
  )
}

/* ------------------------------------------------------------- panel body */

/** Props of {@link FactoryCockpitBody}: pure data in, markup out. */
export interface FactoryCockpitBodyProps {
  readonly t: CodeFactoryTranslate
  readonly snapshot: FactorySnapshot
  readonly now: number
  /**
   * Whether {@link snapshot} is a full snapshot. When false it is an index
   * summary: its five scalar fields are real, but every collection is a
   * normalization artifact (docs/API-CONTRACTS.md §7.3), so the columns are not
   * rendered at all rather than showing an empty roster and an empty pipeline
   * that would read as "this factory has no members".
   */
  readonly complete: boolean
}

/**
 * The three columns, as a pure projection of one snapshot.
 *
 * Exported separately from {@link FactoryCockpit} so the layout can be rendered
 * against a fixture without a host (offline verification, story-style specs).
 *
 * @param props - translation seat, snapshot, clock, and its completeness.
 * @returns the alert strip (when the snapshot carries any) above the ROSTER /
 *   PIPELINE + WORK OUTPUT / always-on details column grid, or the "waiting for
 *   the full snapshot" notice while only a summary is known.
 */
export function FactoryCockpitBody({ t, snapshot, now, complete }: FactoryCockpitBodyProps): ReactNode {
  const stats = aggregate(snapshot, now)
  const [choice, setChoice] = useState<{ factoryId: string; role: string } | undefined>(undefined)

  const selected = useMemo<SnapshotMember | undefined>(() => {
    const wanted = choice && choice.factoryId === snapshot.id ? snapshot.members.find(m => m.role === choice.role) : undefined
    return wanted ?? pickMember(snapshot.members)
  }, [choice, snapshot])

  const messages = useMemo(() => {
    if (!selected) return []
    return snapshot.feed
      .filter(message => message.from === selected.role || message.to === selected.role)
      .slice()
      .sort((left, right) => left.ts - right.ts)
  }, [selected, snapshot.feed])

  // An index summary carries no members, stages, artifacts or DoD. Rendering the
  // columns anyway would show four empty lists — indistinguishable from a real
  // factory that has not started, which is exactly the defect this guards
  // against. The hook upgrades the next request to `?id=`, so this is transient.
  if (!complete) {
    return (
      <div className="cf-fill cf-scroll">
        <EmptyBlock title={t('state.summary.title')} body={t('state.summary.body')} />
      </div>
    )
  }

  const activeStages = snapshot.stages.filter(stage => stage.status === 'active' || stage.status === 'gate')
  const progressColor = snapshot.phase === 'delivered' ? TOKEN.success : TOKEN.brand
  const liveWork = selected ? PULSING_MEMBER_STATUS[selected.status] : false
  const selectedSwatch = selected ? roleSwatch(selected.role, selected.color) : ''

  // The three columns are hoisted into a local so the alert strip can be their
  // preceding sibling — a full-width flex child of `.cf-root`, not a fourth grid
  // item — without reindenting the grid itself.
  const columns = (
    <div className="cf-body">
      {/* ------------------------------------------------------------ left */}
      <aside className="cf-col cf-left" aria-label={t('aria.roster')}>
        <div className="cf-col-head">
          <span className="cf-col-title cf-mono">{t('roster.title')}</span>
          <span className="cf-col-note cf-mono">{t('roster.active', { active: stats.activeMembers, total: stats.totalMembers })}</span>
        </div>
        <div className="cf-fill cf-scroll">
          {snapshot.members.length === 0 ? (
            <EmptyBlock title={t('roster.empty')} body={t('work.empty.body')} />
          ) : (
            snapshot.members.map(member => {
              const color = MEMBER_STATUS_COLOR[member.status]
              const swatch = roleSwatch(member.role, member.color)
              const isActive = selected?.role === member.role
              const belongs = snapshot.stages.find(stage => stage.id === member.currentStage)
              return (
                <button
                  key={member.role}
                  type="button"
                  className={isActive ? 'cf-role cf-role-on' : 'cf-role'}
                  aria-label={t('aria.role', { role: member.title })}
                  title={member.duties}
                  onClick={() => setChoice({ factoryId: snapshot.id, role: member.role })}
                >
                  <div className="cf-role-top">
                    <RoleAvatar role={member.role} swatch={swatch} codename={member.codename} title={member.title} size={18} />
                    <span className="cf-role-name">{member.title}</span>
                    <span
                      className="cf-chip cf-mono"
                      style={{ color: roleInk(swatch), borderColor: wash(swatch, 45), background: wash(swatch, 12) }}
                    >
                      {member.codename}
                    </span>
                  </div>
                  <div className="cf-role-meta cf-mono">
                    <span className="cf-role-state" style={{ color }}>
                      <Led color={color} pulse={PULSING_MEMBER_STATUS[member.status]} />
                      <span>{t(`member.status.${member.status}`)}</span>
                    </span>
                    <span style={{ color: TOKEN.labelSecondary }}>
                      {t(member.tier === 'reasoner' ? 'roster.tier.reasoner' : 'roster.tier.chat')}
                      {member.tokens > 0 ? ` · ${formatTokens(member.tokens)}` : ''}
                    </span>
                  </div>
                  <div className="cf-role-note cf-mono">
                    {member.spawnError
                      ? `${t('work.spawnError')}: ${member.spawnError}`
                      : belongs
                        ? `${belongs.name}${belongs.round > 0 ? ` · ${t('work.round', { round: belongs.round })}` : ''}`
                        : t('roster.stageNone')}
                  </div>
                </button>
              )
            })
          )}
        </div>
        <div className="cf-legend cf-mono">
          <div className="cf-legend-row">
            <span>{t('roster.tier.reasoner')}</span>
            <span>{t('roster.legend.reasoner')}</span>
          </div>
          <div className="cf-legend-row">
            <span>{t('roster.tier.chat')}</span>
            <span>{t('roster.legend.chat')}</span>
          </div>
        </div>
      </aside>

      {/* ---------------------------------------------------------- middle */}
      <section className="cf-col cf-mid" aria-label={t('aria.pipeline')}>
        <div className="cf-pipe">
          <div className="cf-pipe-head">
            <span className="cf-col-title cf-mono">{t('pipeline.title')}</span>
            <span className="cf-col-note cf-mono">
              {snapshot.pipeline || t('format.none')} · {t('pipeline.subtitle')}
            </span>
          </div>
          {snapshot.stages.length === 0 ? (
            <EmptyBlock title={t('pipeline.empty')} />
          ) : (
            <div className="cf-pipe-track cf-scroll" role="list">
              {snapshot.stages.map((stage, index) => (
                <div key={stage.id} role="listitem" style={{ display: 'flex', alignItems: 'center', flex: 'none' }}>
                  {index > 0 ? <PipelineConnector previous={snapshot.stages[index - 1]} /> : null}
                  <StageChip stage={stage} t={t} />
                </div>
              ))}
            </div>
          )}
          <div className="cf-pipe-legend cf-mono">
            <span className="cf-pipe-legend-item">
              <IconBranch /> {t('pipeline.legend.parallel')}
            </span>
            <span className="cf-pipe-legend-item">
              <IconShield /> {t('pipeline.legend.approval')}
            </span>
            <span className="cf-pipe-legend-item">
              <span className="cf-led" style={{ color: TOKEN.error }} /> {t('pipeline.legend.rework')}
            </span>
          </div>
        </div>

        <div className="cf-work">
          {selected ? (
            <>
              <div className="cf-work-head">
                <div className="cf-work-avatar">
                  <RoleAvatar
                    role={selected.role}
                    swatch={selectedSwatch}
                    codename={selected.codename}
                    title={selected.title}
                    size={32}
                  />
                  <span className="cf-work-code cf-mono" style={{ color: roleInk(selectedSwatch) }}>
                    {selected.codename}
                  </span>
                </div>
                <div className="cf-work-id">
                  <div className="cf-work-name">
                    <span>{selected.title}</span>
                    <span
                      className="cf-chip cf-mono"
                      style={{ color: MEMBER_STATUS_COLOR[selected.status], borderColor: wash(MEMBER_STATUS_COLOR[selected.status], 45) }}
                    >
                      {t(`member.status.${selected.status}`)}
                    </span>
                  </div>
                  <div className="cf-work-duties">{selected.duties || t('format.none')}</div>
                </div>
                <div className="cf-work-side cf-mono">
                  <span>
                    {t('roster.model')}: {t(selected.tier === 'reasoner' ? 'roster.tier.reasoner' : 'roster.tier.chat')}
                  </span>
                  {selected.sessionId ? <span>{t('work.session')}: {selected.sessionId.slice(0, 12)}</span> : null}
                  <span>{t('work.messages', { count: messages.length })}</span>
                </div>
              </div>
              <div className="cf-stream cf-scroll">
                <div className="cf-stream-head cf-mono">{t('work.title')}</div>
                {messages.length === 0 ? (
                  <EmptyBlock title={t('work.streamEmpty')} body={t('work.empty.body')} />
                ) : (
                  messages.map((message, index) => (
                    <MessageRow
                      key={message.id}
                      snapshot={snapshot}
                      t={t}
                      message={message}
                      caret={liveWork && index === messages.length - 1}
                    />
                  ))
                )}
              </div>
              {selected.spawnError ? (
                <div className="cf-halt cf-mono" style={{ color: TOKEN.error }}>
                  {t('work.spawnError')}: {selected.spawnError}
                </div>
              ) : null}
            </>
          ) : (
            <div className="cf-fill cf-scroll">
              <EmptyBlock title={t('work.none')} body={t('work.empty.body')} />
            </div>
          )}
          <div className="cf-halt cf-mono">
            <span>
              {t('header.progress')} {stats.overall}%
            </span>
            <div className="cf-meter" role="progressbar" aria-label={t('aria.progress', { percent: stats.overall })} aria-valuenow={stats.overall} aria-valuemin={0} aria-valuemax={100}>
              <div className="cf-meter-fill" style={{ width: `${stats.overall}%`, background: progressColor }} />
            </div>
            <span>
              {t('header.tokens')} {formatTokens(stats.tokens)}
            </span>
            <span>
              {activeStages.length > 0 ? `${activeStages[0]?.name ?? ''}` : t('format.none')}
            </span>
          </div>
        </div>
      </section>

      {/* ----------------------------------------------------------- right */}
      <aside className="cf-col cf-right" aria-label={t('aria.detail')}>
        {/* One scroll container, three always-on sections: the column answers
            "what is happening / what exists / what is still owed" without a tab
            switch, and each section header sticks while its own rows scroll. */}
        <div className="cf-right-scroll cf-scroll">
          <section className="cf-right-section" aria-label={t('section.feed')}>
            <div className="cf-right-head cf-mono">
              <span className="cf-col-title">{t('section.feed')}</span>
              <span className="cf-col-note">{t('section.feedNote', { count: snapshot.feed.length })}</span>
            </div>
            <div className="cf-pad">
              {snapshot.feed.length === 0 ? (
                <EmptyBlock title={t('feed.empty.title')} body={t('feed.empty.body')} />
              ) : (
                snapshot.feed
                  .slice()
                  .sort((left, right) => left.ts - right.ts)
                  .map(message => <MessageRow key={message.id} snapshot={snapshot} t={t} message={message} caret={false} />)
              )}
            </div>
          </section>

          <section className="cf-right-section" aria-label={t('section.artifacts')}>
            <div className="cf-right-head cf-mono">
              <span className="cf-col-title" title={t('artifacts.title')}>{t('section.artifacts')}</span>
              <span className="cf-col-note">{t('section.artifactsNote', { count: snapshot.artifacts.length })}</span>
            </div>
            <div className="cf-pad">
              {snapshot.artifacts.length === 0 ? (
                <EmptyBlock title={t('artifacts.empty')} wide />
              ) : (
                snapshot.artifacts.map(artifact => {
                  const owner = roleView(snapshot, artifact.by, t)
                  return (
                    <div key={artifact.path} className="cf-card">
                      <IconDoc />
                      <div className="cf-card-main">
                        <div className="cf-card-name cf-mono cf-ellipsis" title={artifact.path}>
                          {artifact.path}
                        </div>
                        <div className="cf-card-sub cf-mono">
                          {t('artifacts.by', { role: owner.title })} · {t('artifacts.stage', { stage: stageName(snapshot, artifact.stage) ?? artifact.stage })}
                        </div>
                      </div>
                      <span className="cf-card-num cf-mono">{formatBytes(artifact.bytes)}</span>
                    </div>
                  )
                })
              )}
            </div>
          </section>

          <section className="cf-right-section" aria-label={t('section.dod')}>
            <div className="cf-right-head cf-mono">
              <span className="cf-col-title" title={t('dod.title')}>{t('section.dod')}</span>
              <span className="cf-col-note">{t('section.dodNote', { passed: stats.dodPassed, total: stats.dodTotal })}</span>
            </div>
            <div className="cf-pad">
              {snapshot.dod.length === 0 ? (
                <EmptyBlock title={t('dod.empty')} wide />
              ) : (
                snapshot.dod.map(item => {
                  const verdict = dodVerdict(item)
                  const skipped = verdict === 'skipped'
                  const good = verdict === 'passed'
                  const color = good ? TOKEN.success : skipped ? TOKEN.labelSecondary : TOKEN.idle
                  return (
                    <div key={item.id} className="cf-card" style={good ? { borderColor: wash(TOKEN.success, 35) } : undefined} title={item.evidence}>
                      <span style={{ color, flex: 'none', marginTop: 1 }}>{good ? <IconCheck /> : <IconCross />}</span>
                      <div className="cf-card-main">
                        <div className="cf-card-name" style={{ whiteSpace: 'normal', color: good ? TOKEN.labelPrimary : TOKEN.labelSecondary }}>
                          {item.id}. {item.label}
                        </div>
                        {item.evidence ? (
                          <div className="cf-card-sub cf-mono cf-ellipsis" title={item.evidence}>
                            {t('dod.evidence')}: {item.evidence}
                          </div>
                        ) : null}
                      </div>
                      <span className="cf-card-num cf-mono" style={{ color }}>
                        {good ? t('dod.itemOk') : skipped ? t('dod.itemSkip') : t('dod.itemFail')}
                      </span>
                    </div>
                  )
                })
              )}
              <div className="cf-dod-summary cf-mono">
                {t('dod.passed', { passed: stats.dodPassed, total: stats.dodTotal })}
              </div>
            </div>
          </section>

          <EvolutionSection snapshot={snapshot} t={t} />
        </div>
      </aside>
    </div>
  )

  return (
    <>
      {/* Above the columns and full width: the panel's only channel for telling
          someone that the pipeline is waiting on them. `AlertStrip` renders
          nothing at all when the snapshot carries no alerts. */}
      <AlertStrip t={t} alerts={snapshot.alerts} />
      {columns}
    </>
  )
}

/* ----------------------------------------------------------------- header */

/**
 * What the cockpit's request is currently bound to.
 *
 * - `session` — the current session's factory (`?sessionId=`); the normal state.
 * - `picked`  — a factory the user chose from the header picker (`?id=`).
 * - `index`   — nothing of ours yet: the only request left is the bare route,
 *   which returns the cross-workspace index. It fills the picker and nothing
 *   else; the panel shows "no factory for this session" rather than a row from
 *   another workspace's project.
 */
export type FactoryScope = 'session' | 'picked' | 'index'

/** Props of {@link FactoryCockpitHeader}. */
export interface FactoryCockpitHeaderProps {
  readonly t: CodeFactoryTranslate
  readonly snapshot: FactorySnapshot | undefined
  readonly feed: FactoryStateFeed
  readonly now: number
  readonly selectedId: string | undefined
  readonly onSelect: (id: string | undefined) => void
  /**
   * Whether the feed's snapshot is a full snapshot. A summary's identity fields
   * are real and still rendered; its derived metrics are not, so they show the
   * "unknown" placeholder instead of four zeroes that read as real data.
   */
  readonly complete: boolean
  /** What the request is bound to; shown so the user can tell whose factory this is. */
  readonly scope: FactoryScope
}

/** Per-scope chip colour. `picked` is amber: an override of the session scope. */
const SCOPE_COLOR: Readonly<Record<FactoryScope, string>> = {
  session: TOKEN.brand,
  picked: TOKEN.warn,
  index: TOKEN.idle,
}

/**
 * The cockpit's top strip: identity, phase, link state, scope, mission progress,
 * metrics, and the factory picker. Exported so a headless check can render it
 * against a fixture feed.
 *
 * @param props - translation seat, snapshot, feed state, clock, completeness, scope, and picker wiring.
 * @returns the header markup.
 */
export function FactoryCockpitHeader({
  t,
  snapshot,
  feed,
  now,
  selectedId,
  onSelect,
  complete,
  scope,
}: FactoryCockpitHeaderProps): ReactNode {
  // Metrics are aggregates over members/stages/dod/artifacts — none of which an
  // index summary carries, so a summary yields no stats rather than zero stats.
  const stats = snapshot && complete ? aggregate(snapshot, now) : undefined
  const phaseColor = snapshot ? PHASE_COLOR[snapshot.phase] : TOKEN.idle
  const linkColor = LINK_COLOR[feed.status]
  const progress = stats?.overall ?? 0
  // What is blocking the pipeline, against everything waiting on a human. The
  // badge counts the blocking ones when there are any — that is the number that
  // means "nothing moves without you" — and the total otherwise.
  const alerts: readonly SnapshotAlert[] = snapshot?.alerts ?? []
  const actions = alerts.filter(alert => alert.severity === 'action').length
  const alertColor = actions > 0 ? TOKEN.error : TOKEN.warn
  const firstAlert = alerts[0]
  return (
    <header className="cf-header">
      <div className="cf-brand">
        <IconRadar />
        <div style={{ minWidth: 0 }}>
          <div className="cf-brand-name cf-mono">{t('app.brand')}</div>
          <div className="cf-brand-sub cf-mono">{t('app.brandSub')}</div>
        </div>
      </div>

      <span className="cf-badge cf-mono" style={{ color: phaseColor, borderColor: wash(phaseColor, 40) }}>
        <Led color={phaseColor} pulse={snapshot?.phase === 'running'} />
        {snapshot ? t(`header.phase.${snapshot.phase}`) : t('header.factoryNone')}
      </span>

      <span className="cf-badge cf-mono" style={{ color: linkColor, borderColor: wash(linkColor, 40) }} title={feed.error}>
        <Led color={linkColor} pulse={feed.status === 'connecting' || feed.status === 'stale'} />
        {t(`header.link.${feed.status}`)}
      </span>

      {/* Same shape as the phase badge next door — the severity token, a 40%
          wash of it for the border — plus a 12% wash of it as a background, so
          it reads as the loudest chip in the row. Absent when nothing is owed. */}
      {firstAlert ? (
        <span
          className="cf-badge cf-mono"
          style={{ color: alertColor, borderColor: wash(alertColor, 40), background: wash(alertColor, 12) }}
          title={t('alert.badgeTitle', { title: firstAlert.title, next: firstAlert.next })}
        >
          {t('alert.badge', { count: actions > 0 ? actions : alerts.length })}
        </span>
      ) : null}

      <span
        className="cf-chip cf-mono"
        style={{ color: SCOPE_COLOR[scope], borderColor: wash(SCOPE_COLOR[scope], 40) }}
        title={t('header.scope.hint')}
      >
        {t(`header.scope.${scope}`)}
      </span>

      <div className="cf-mission">
        <div className="cf-mission-line cf-mono">
          <span className="cf-ellipsis">
            {t('header.mission')}: {snapshot ? snapshot.name : t('header.factoryNone')}
          </span>
          <span className="cf-ellipsis">
            {snapshot?.taskType ? `${t('header.taskType')} ${snapshot.taskType}` : ''}
            {snapshot?.securityTriggered ? ` · ${t('header.security')} ${t('header.securityOn')}` : ''}
          </span>
        </div>
        <div className="cf-mission-text cf-mono" title={snapshot?.brief}>
          {snapshot?.brief || t('empty.body')}
        </div>
        {stats ? (
          <div
            className="cf-bar"
            role="progressbar"
            aria-label={t('aria.progress', { percent: progress })}
            aria-valuenow={progress}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div
              className="cf-bar-fill"
              style={{ width: `${progress}%`, background: snapshot?.phase === 'delivered' ? TOKEN.success : TOKEN.brand }}
            />
          </div>
        ) : null}
      </div>

      <div className="cf-metrics cf-mono">
        <div className="cf-metric">
          <span className="cf-metric-k">{t('header.tokens')}</span>
          <span className="cf-metric-v">{stats ? formatTokens(stats.tokens) : t('format.none')}</span>
        </div>
        <div className="cf-metric">
          <span className="cf-metric-k">{t('header.artifacts')}</span>
          <span className="cf-metric-v">{stats ? stats.artifacts : t('format.none')}</span>
        </div>
        <div className="cf-metric">
          <span className="cf-metric-k">{t('header.dod')}</span>
          <span className="cf-metric-v">{stats ? `${stats.dodPassed}/${stats.dodTotal}` : t('format.none')}</span>
        </div>
        <div className="cf-metric">
          <span className="cf-metric-k">{t('header.elapsed')}</span>
          <span className="cf-metric-v">{stats ? formatDuration(stats.elapsedMs) : t('format.none')}</span>
        </div>
        <div className="cf-metric">
          <span className="cf-metric-k">{t('header.clock')}</span>
          <span className="cf-metric-v" style={{ color: TOKEN.brand }}>
            {formatClock(now)}
          </span>
        </div>
      </div>

      <div className="cf-actions">
        {feed.factories.length > 0 ? (
          /*
           * One source of truth for what is selected: the explicit pick, and
           * only the explicit pick. Deriving `value` from the displayed snapshot
           * as well let the control disagree with the state — when no <option>
           * matched, the browser showed its own first row while the panel body
           * showed a different factory, which reads as "a name and an id that do
           * not belong together". The empty option makes "no explicit pick" a
           * representable, selectable state, and selecting it returns the panel
           * to this session's own factory.
           */
          <select
            className="cf-select cf-mono"
            aria-label={t('header.pickFactory')}
            value={selectedId ?? ''}
            onChange={event => onSelect(event.target.value || undefined)}
          >
            <option value="">{t('header.pickFactoryHint')}</option>
            {feed.factories.map(factory => (
              <option key={factory.id} value={factory.id}>
                {factory.name} · {factory.id}
              </option>
            ))}
          </select>
        ) : null}
        <button type="button" className="cf-btn cf-mono" onClick={feed.reload} title={t('header.refresh')}>
          <IconRefresh />
          {t('header.refresh')}
        </button>
      </div>
    </header>
  )
}

/* ------------------------------------------------------------ main panel */

/**
 * The waiting-state headline for a link that has no snapshot to show.
 *
 * The headline stays "no factory yet" from the first tick onward — only the
 * sub-line reports transport progress — so a slow first read cannot flash a
 * different message and then swap it out.
 */
function waitingTitle(t: CodeFactoryTranslate, feed: FactoryStateFeed): string {
  switch (feed.status) {
    case 'error':
      return t('empty.error', { message: feed.error ?? '' })
    case 'stale':
      return t('empty.stale')
    default:
      return t('empty.title')
  }
}

/**
 * The poll scope the cockpit actually asks for.
 *
 * This is the one place the panel's request scope is decided, and it is exported
 * so the offline harness can hold it to the contract. The defect it encodes is a
 * main panel that only ever polled the bare route: that route returns the
 * cross-workspace **index** (docs/API-CONTRACTS.md §7.1/§7.3), five summary
 * fields with no members, stages, DoD or feed — so the header filled in while
 * everything else rendered as empty collections. Naming this session upgrades
 * the request to the full snapshot, exactly like the turn card does it.
 *
 * An explicit pick from the header picker outranks the session: `factoryStateUrl`
 * gives `?id=` precedence, so the derivation can never override a user's choice.
 *
 * @param selectedId - the user's explicit pick, or `undefined` for none.
 * @param sessionId - the session this panel speaks for, or `undefined` if unknown.
 * @returns the scope `useFactoryState` polls with.
 */
export function cockpitPollTarget(selectedId: string | undefined, sessionId: string | undefined): PollTarget {
  return { factoryId: selectedId, sessionId }
}

/**
 * The cockpit's `main`-slot occupant.
 *
 * @param props - the injected business face plus the framework's `t` seat.
 * @returns the full-width three-column cockpit, or its waiting empty state.
 */
export function FactoryCockpit(props: FactoryCockpitProps): ReactNode {
  const { t, route, pollMs, useSessions } = props
  // `selectedId` is only ever the user's explicit pick from the header picker.
  const [selectedId, setSelectedId] = useState<string | undefined>(undefined)
  /**
   * The session this panel speaks for.
   *
   * `main` is root-scoped, so the identity comes off the session list rather
   * than a session binding. It is what makes the poll ask for *this* project:
   * the host turns `?sessionId=` into that session's workspace and factory
   * (docs/API-CONTRACTS.md §7.2), whereas the bare route would return every
   * workspace's factories and put someone else's project on screen.
   *
   * `currentSessionId` is passed by reference on purpose: the seat is a
   * snapshot-selector hook, and a module-level selector keeps a stable identity
   * across renders.
   */
  const sessionId: string | undefined = useSessions(currentSessionId)
  // One object, two consumers: the poller and the header's scope chip. Deriving
  // the chip from the poll target is deliberate — the chip then *is* an
  // observation of what was requested, not a second guess at it.
  const pollTarget = cockpitPollTarget(selectedId, sessionId)
  const feed = useFactoryState({ route, pollMs, ...pollTarget })
  // What the panel is bound to, shown in the header. The index is never a
  // display source, so "index" means "no factory of ours yet", not "the newest
  // factory on the machine".
  const scope: FactoryScope = pollTarget.factoryId ? 'picked' : pollTarget.sessionId ? 'session' : 'index'
  const now = useNow(1000)
  const snapshot = feed.snapshot

  return (
    <div className="cf-root">
      <span className="cf-scan" aria-hidden="true" />
      <FactoryCockpitHeader
        t={t}
        snapshot={snapshot}
        feed={feed}
        now={now}
        selectedId={selectedId}
        onSelect={setSelectedId}
        complete={feed.complete}
        scope={scope}
      />
      {snapshot ? (
        <FactoryCockpitBody key={snapshot.id} t={t} snapshot={snapshot} now={now} complete={feed.complete} />
      ) : (
        <div className="cf-fill cf-scroll">
          <EmptyBlock
            title={waitingTitle(t, feed)}
            body={feed.status === 'error' ? t('empty.body') : t('empty.waiting')}
            action={
              <button type="button" className="cf-btn cf-mono" onClick={feed.reload}>
                <IconRefresh />
                {t('empty.retry')}
              </button>
            }
          />
        </div>
      )}
    </div>
  )
}

/* --------------------------------------------------------- sidebar entry */

/**
 * `sidebar.panellist` entry: the icon for this plugin's `main` panel.
 *
 * The sidebar owns the row: it declares `sidebar.panellist` as a list whose
 * *"each list id addresses the matching main panel; the sidebar owns the button
 * and resolves its label from list metadata"*. So this component renders the
 * glyph only — no `<button>`, no `onClick`, no accessible name (a nested
 * interactive element inside the shell's button would be invalid HTML, and the
 * row already performs `selectPanel` for the matching `main` key).
 *
 * The owner share drives the two things the shell wants the glyph to express:
 *
 *   `size`   — the requested square edge in pixels, so the icon matches the
 *              rail's other panel glyphs at whatever geometry the column is in.
 *   `active` — whether this panel is the selected one in the main column.
 *              Selected: the brand token, so the choice is unambiguous.
 *              Otherwise `currentColor`, which lets the shell's own hover and
 *              rail styling show through instead of fighting it.
 *
 * A small dot still marks a running factory; it is decorative and carries no
 * interactive semantics of its own.
 *
 * @param props - the owner share plus the injected business face and `t` seat.
 * @returns the panel glyph, sized and tinted for the sidebar row.
 */
export function FactorySidebarEntry(props: FactorySidebarEntryProps): ReactNode {
  const { route, pollMs, size, active } = props
  const feed = useFactoryState({ route, pollMs })
  const running = feed.snapshot?.phase === 'running'
  return (
    <span className="cf-entry-icon" style={{ width: size, height: size, color: active ? TOKEN.brand : 'currentColor' }}>
      <IconGrid size={size} />
      {running ? <span className="cf-entry-dot" aria-hidden="true" /> : null}
    </span>
  )
}

/* ------------------------------------------------------- conversation card */

/**
 * `conversation.chat.turnTail` contribution: a compact summary of **this
 * session's** factory that opens the cockpit. Renders nothing while the host
 * reports no factory for the session, so the turn tail stays clean in ordinary
 * conversations.
 *
 * The poll is scoped by `sessionId` (`?sessionId=`, docs/API-CONTRACTS.md §7.1):
 * the card must show the factory this conversation is driving, not whichever
 * factory happens to be the most recently updated in the cross-workspace index.
 * The host resolves the workspace from the session itself; no path is ever sent.
 *
 * @param props - the session-scope standard seat, the injected business face, and `t`.
 * @returns the summary card, or `null` when there is no factory for this session.
 */
export function FactoryTurnCard(props: FactoryTurnCardProps): ReactNode {
  const { t, route, pollMs, openCockpit, sessionId } = props
  const feed = useFactoryState({ route, pollMs, sessionId })
  const now = useNow(5000)
  const snapshot = feed.snapshot
  if (!snapshot) return null

  const stats = aggregate(snapshot, now)
  const phaseColor = PHASE_COLOR[snapshot.phase]
  const stage = snapshot.stages.find(item => item.status === 'active' || item.status === 'gate')
  // A summary's collections are normalization artifacts; the card shows the
  // identity it really has and waits rather than counting to zero.
  const detailed = feed.complete
  return (
    <div className="cf-card-shell">
      <div className="cf-card-head">
        <span className="cf-brand-name cf-mono" style={{ fontSize: 11, letterSpacing: '.16em' }}>
          {t('card.title')}
        </span>
        <span className="cf-badge cf-mono" style={{ color: phaseColor, borderColor: wash(phaseColor, 40) }}>
          <Led color={phaseColor} pulse={snapshot.phase === 'running'} />
          {t(`header.phase.${snapshot.phase}`)}
        </span>
        <span className="cf-chip cf-mono cf-ellipsis" style={{ maxWidth: 220 }} title={snapshot.brief}>
          {snapshot.name}
        </span>
      </div>
      {detailed ? (
        <div className="cf-card-stats cf-mono">
          <span>{t('card.stage', { done: stats.stagesPassed, total: stats.stagesTotal })}</span>
          <span>{t('card.members', { count: stats.totalMembers })}</span>
          <span>{t('card.dod', { passed: stats.dodPassed, total: stats.dodTotal })}</span>
          <span>{t('card.artifacts', { count: stats.artifacts })}</span>
          {stage ? <span style={{ color: STAGE_STATUS_COLOR[stage.status] }}>{stage.name}</span> : <span>{t('card.waiting')}</span>}
        </div>
      ) : (
        <div className="cf-card-stats cf-mono">
          <span>{t('card.waiting')}</span>
        </div>
      )}
      <div className="cf-card-head">
        <div className="cf-bar" style={{ flex: '1 1 120px', marginTop: 0 }}>
          <div
            className="cf-bar-fill"
            style={{ width: `${detailed ? stats.overall : 0}%`, background: snapshot.phase === 'delivered' ? TOKEN.success : TOKEN.brand }}
          />
        </div>
        <button type="button" className="cf-linkish cf-mono" onClick={openCockpit}>
          {t('card.open')}
        </button>
        <span className="cf-card-sub cf-mono">
          {t('card.updated', { time: formatClock(snapshot.updatedAt || snapshot.createdAt) })}
        </span>
      </div>
    </div>
  )
}
