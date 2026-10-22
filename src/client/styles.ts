/**
 * Cockpit styling: theme tokens + a small scoped stylesheet.
 *
 * Two hard rules from docs/API-CONTRACTS.md §2.5:
 *
 *   1. **Every semantic colour is a `--dsw-alias-*` token.** The panel must
 *      render correctly in both light and dark themes, so no status is ever
 *      expressed with a hard-coded hex value.
 *   2. **The 12 role colours are the prototype's classification palette.** They
 *      have no token because they carry no meaning; they are decoration. They
 *      are always mixed toward `--dsw-alias-label-primary`, which keeps the
 *      chip legible on a light background too. If `color-mix()` is unavailable
 *      the declaration is dropped and the text falls back to the inherited
 *      label colour — the chip never becomes unreadable.
 *
 * Layout is CSS-in-JS over a fixed set of `.cf-*` class names: inline style
 * objects cannot express container/media queries, and the cockpit has to stack
 * its three columns when the panel — not the viewport — gets narrow.
 *
 * @module dsh-code-factory/client/styles
 */

import type { AlertSeverity, FactoryPhase, MemberStatus, MessageKind, StageStatus } from '../shared/types.js'
import type { FactoryLinkStatus } from './api.js'

/* ---------------------------------------------------------------- tokens */

/**
 * The verified theme tokens this panel uses (docs/API-CONTRACTS.md §2.5).
 *
 * Values are `string`: every consumer interpolates them into a `var(...)`
 * expression or hands them to an inline style, where the literal identity of
 * each token adds nothing but a const assertion.
 */
export const TOKEN = {
  bgBase: 'var(--dsw-alias-bg-base)',
  bgLayer1: 'var(--dsw-alias-bg-layer-1)',
  bgLayer2: 'var(--dsw-alias-bg-layer-2)',
  bgOverlay: 'var(--dsw-alias-bg-overlay)',
  borderL1: 'var(--dsw-alias-border-l1)',
  borderL2: 'var(--dsw-alias-border-l2)',
  brand: 'var(--dsw-alias-brand-primary)',
  labelPrimary: 'var(--dsw-alias-label-primary)',
  labelSecondary: 'var(--dsw-alias-label-secondary)',
  success: 'var(--dsw-alias-state-success-primary)',
  error: 'var(--dsw-alias-state-error-primary)',
  warn: 'var(--dsw-alias-state-warn-primary)',
  idle: 'var(--dsw-alias-state-idle-primary)',
  sidebarFill: 'var(--dsw-specific-sidebar-fill)',
}

/* ------------------------------------------------------- semantic colours */

/** Member lifecycle → semantic token. `working` is the only "live" state. */
export const MEMBER_STATUS_COLOR: Readonly<Record<MemberStatus, string>> = {
  staged: TOKEN.idle,
  idle: TOKEN.idle,
  working: TOKEN.brand,
  rework: TOKEN.warn,
  blocked: TOKEN.error,
  done: TOKEN.success,
  error: TOKEN.error,
  removed: TOKEN.idle,
}

/** Members whose LED pulses (still owed work). */
export const PULSING_MEMBER_STATUS: Readonly<Record<MemberStatus, boolean>> = {
  staged: false,
  idle: false,
  working: true,
  rework: true,
  blocked: false,
  done: false,
  error: false,
  removed: false,
}

/** Stage lifecycle → semantic token. */
export const STAGE_STATUS_COLOR: Readonly<Record<StageStatus, string>> = {
  pending: TOKEN.idle,
  active: TOKEN.brand,
  gate: TOKEN.warn,
  passed: TOKEN.success,
  rejected: TOKEN.error,
}

/** Mailbox message kind → semantic token (the feed's left rule). */
export const FEED_KIND_COLOR: Readonly<Record<MessageKind, string>> = {
  system: TOKEN.idle,
  dispatch: TOKEN.brand,
  handoff: TOKEN.brand,
  report: TOKEN.success,
  approval: TOKEN.warn,
  blocked: TOKEN.warn,
  reject: TOKEN.error,
}

/** Factory phase → semantic token. */
export const PHASE_COLOR: Readonly<Record<FactoryPhase, string>> = {
  staged: TOKEN.warn,
  running: TOKEN.brand,
  halted: TOKEN.warn,
  delivered: TOKEN.success,
  discarded: TOKEN.idle,
}

/** Host link status → semantic token. */
export const LINK_COLOR: Readonly<Record<FactoryLinkStatus, string>> = {
  idle: TOKEN.idle,
  connecting: TOKEN.warn,
  live: TOKEN.success,
  stale: TOKEN.warn,
  error: TOKEN.error,
}

/** Alert severity → semantic token: `action` is the danger colour, `attention` the warning colour. */
export const ALERT_SEVERITY_COLOR: Readonly<Record<AlertSeverity, string>> = {
  action: TOKEN.error,
  attention: TOKEN.warn,
}

/* -------------------------------------------------- role classification */

/**
 * Decorative palette keyed by the registry's **canonical** role ids.
 *
 * Keys mirror `src/domain/roles.ts` exactly — the canonical twelve plus the
 * add-on jobs — so a lesson card for a role this factory never staffed still
 * gets that role's own colour. Two non-roster parties (`captain` / `system`)
 * are parties the feed can name but the roster never contains; the legacy
 * `sec_eng` spelling is kept as the one alias still found in records written
 * before the registry renamed the security job. Purely decorative: never a
 * status signal.
 */
export const FALLBACK_ROLE_COLORS: Readonly<Record<string, string>> = {
  /* The two feed-only parties. */
  captain: '#22d3ee',
  system: '#94a3b8',
  /* The canonical twelve (src/domain/roles.ts). */
  router: '#22d3ee',
  pm: '#60a5fa',
  ui_designer: '#e879f9',
  sys_arch: '#a78bfa',
  db_arch: '#818cf8',
  api_designer: '#38bdf8',
  security_eng: '#fbbf24',
  fe_dev: '#34d399',
  be_dev: '#2dd4bf',
  reviewer: '#fb923c',
  qa: '#f87171',
  devops: '#94a3b8',
  /* Add-on jobs the registry can staff on request. */
  perf: '#a3e635',
  po: '#f0abfc',
  tech_writer: '#7dd3fc',
  /* Legacy spelling of `security_eng`, still present in old lesson records. */
  sec_eng: '#fbbf24',
}

/** Resolve a role's decorative swatch from the snapshot, falling back to the palette. */
export function roleSwatch(role: string, color?: string): string {
  if (color && /^#[0-9a-fA-F]{3,8}$/.test(color)) return color
  return FALLBACK_ROLE_COLORS[role] ?? '#7c8db0'
}

/** Legible role ink: the swatch pulled toward the theme's label colour. */
export function roleInk(swatch: string): string {
  return `color-mix(in oklab, ${swatch} 72%, ${TOKEN.labelPrimary})`
}

/**
 * A translucent wash of any colour — a token or a role swatch.
 *
 * @param color - any CSS colour, including a `--dsw-*` token reference.
 * @param percent - how much of it to keep.
 * @returns a `color-mix()` expression; engines without support drop the
 *   declaration and fall back to whatever the cascade already provided.
 */
export function wash(color: string, percent: number): string {
  return `color-mix(in oklab, ${color} ${percent}%, transparent)`
}

/* --------------------------------------------------------------- stylesheet */

/**
 * One scoped stylesheet for the cockpit, its sidebar entry, and the turn card.
 *
 * Layout responds to the panel's own inline size (`@container`), with a
 * viewport media-query fallback for engines without container queries.
 */
export const FACTORY_CSS = `
.cf-root{
  position:relative;display:flex;flex-direction:column;box-sizing:border-box;
  width:100%;height:100%;min-height:0;flex:1 1 auto;overflow:hidden;
  background:${TOKEN.bgBase};color:${TOKEN.labelPrimary};
  container-type:inline-size;container-name:cf;
  font-size:12px;line-height:1.5;
}
.cf-mono{font-family:ui-monospace,SFMono-Regular,'JetBrains Mono','Cascadia Mono',Menlo,Consolas,'Noto Sans SC',monospace}
.cf-scan{
  position:absolute;inset:0;z-index:4;pointer-events:none;
  background:repeating-linear-gradient(to bottom,transparent 0 2px,color-mix(in oklab,${TOKEN.labelPrimary} 3%,transparent) 3px);
  opacity:.55;
}
.cf-scroll{scrollbar-width:thin;scrollbar-color:${TOKEN.borderL2} transparent}
.cf-scroll::-webkit-scrollbar{width:6px;height:6px}
.cf-scroll::-webkit-scrollbar-track{background:transparent}
.cf-scroll::-webkit-scrollbar-thumb{background:${TOKEN.borderL2};border-radius:3px}

/* ---------------------------------------------------------------- header */
.cf-header{
  flex:none;display:flex;align-items:center;gap:16px;flex-wrap:wrap;
  padding:8px 14px;border-bottom:1px solid ${TOKEN.borderL1};
  background:${TOKEN.bgLayer1};
}
.cf-brand{display:flex;align-items:center;gap:9px;min-width:0}
.cf-brand-name{font-size:13px;font-weight:700;letter-spacing:.18em;color:${TOKEN.brand}}
.cf-brand-sub{font-size:9px;letter-spacing:.2em;color:${TOKEN.labelSecondary};white-space:nowrap}
.cf-badge{
  display:inline-flex;align-items:center;gap:6px;padding:3px 9px;border-radius:4px;
  border:1px solid ${TOKEN.borderL1};
  font-size:10px;letter-spacing:.16em;white-space:nowrap;
}
.cf-chip{
  display:inline-flex;align-items:center;gap:4px;padding:1px 5px;border-radius:3px;
  border:1px solid ${TOKEN.borderL2};font-size:9px;white-space:nowrap;
}
.cf-mission{flex:1 1 260px;min-width:180px}
.cf-mission-line{display:flex;align-items:baseline;justify-content:space-between;gap:10px;font-size:9px;letter-spacing:.12em;color:${TOKEN.labelSecondary}}
.cf-mission-text{
  font-size:11px;font-weight:600;letter-spacing:.08em;color:${TOKEN.labelPrimary};
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%;
}
.cf-bar{height:6px;border-radius:3px;background:${TOKEN.bgLayer2};overflow:hidden;margin-top:5px;border:1px solid ${TOKEN.borderL1}}
.cf-bar-fill{height:100%;border-radius:3px;transition:width .5s cubic-bezier(.22,1,.36,1)}
.cf-metrics{display:flex;align-items:center;gap:16px;flex-wrap:wrap}
.cf-metric{display:flex;flex-direction:column;gap:1px;min-width:54px}
.cf-metric-k{font-size:8px;letter-spacing:.18em;color:${TOKEN.labelSecondary}}
.cf-metric-v{font-size:12px;color:${TOKEN.labelPrimary}}
.cf-actions{display:flex;align-items:center;gap:8px;margin-left:auto}
.cf-select{
  appearance:none;padding:4px 22px 4px 8px;border-radius:4px;font-size:10px;
  color:${TOKEN.labelPrimary};background:${TOKEN.bgLayer2};
  border:1px solid ${TOKEN.borderL1};max-width:190px;
  background-image:linear-gradient(45deg,transparent 50%,${TOKEN.labelSecondary} 50%),linear-gradient(135deg,${TOKEN.labelSecondary} 50%,transparent 50%);
  background-position:calc(100% - 12px) 50%,calc(100% - 8px) 50%;
  background-size:4px 4px,4px 4px;background-repeat:no-repeat;
}
.cf-select:focus-visible{outline:2px solid ${TOKEN.brand};outline-offset:1px}
.cf-btn{
  display:inline-flex;align-items:center;gap:5px;padding:4px 9px;border-radius:4px;cursor:pointer;
  font-size:10px;letter-spacing:.06em;color:${TOKEN.labelPrimary};
  background:${TOKEN.bgLayer2};border:1px solid ${TOKEN.borderL1};
}
.cf-btn:hover{border-color:${TOKEN.brand};color:${TOKEN.brand}}
.cf-btn:focus-visible{outline:2px solid ${TOKEN.brand};outline-offset:1px}
.cf-linkish{
  display:inline-flex;align-items:center;gap:5px;padding:0;border:0;background:none;cursor:pointer;
  color:${TOKEN.brand};font-size:10px;letter-spacing:.08em;
}
.cf-linkish:hover{text-decoration:underline}

/* ---------------------------------------------------------------- alerts */
.cf-alerts{
  flex:none;display:flex;flex-direction:column;gap:4px;
  padding:7px 14px;border-bottom:1px solid ${TOKEN.borderL1};background:${TOKEN.bgLayer1};
}
.cf-alert{
  display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;
  padding:4px 8px;border-radius:4px;border:1px solid;border-left-width:3px;
}
.cf-alert-title{font-size:11px;font-weight:700}
.cf-alert-detail{font-size:10px;color:${TOKEN.labelSecondary}}
.cf-alert-next{font-size:10px;color:${TOKEN.labelPrimary}}
.cf-alert-chip{
  display:inline-flex;align-items:center;gap:4px;padding:1px 5px;border-radius:3px;
  border:1px solid ${TOKEN.borderL2};font-size:9px;white-space:nowrap;color:${TOKEN.labelSecondary};
}
.cf-alert-more{font-size:9px;color:${TOKEN.labelSecondary}}

/* ------------------------------------------------------------------ body */
.cf-body{
  flex:1 1 auto;min-height:0;display:grid;
  grid-template-columns:248px minmax(0,1fr) 340px;
}
.cf-col{display:flex;flex-direction:column;min-width:0;min-height:0;background:${TOKEN.bgLayer1}}
.cf-left{border-right:1px solid ${TOKEN.borderL1};background:${TOKEN.sidebarFill}}
.cf-mid{background:${TOKEN.bgBase}}
.cf-right{border-left:1px solid ${TOKEN.borderL1}}
.cf-col-head{
  flex:none;display:flex;align-items:center;justify-content:space-between;gap:8px;
  padding:8px 12px;border-bottom:1px solid ${TOKEN.borderL1};
}
.cf-col-title{font-size:9px;letter-spacing:.22em;color:${TOKEN.labelSecondary}}
.cf-col-note{font-size:9px;color:${TOKEN.labelSecondary}}
.cf-fill{flex:1 1 auto;min-height:0;overflow-y:auto;overflow-x:hidden}

/* ---------------------------------------------------------------- roster */
.cf-role{
  display:block;width:100%;text-align:left;padding:7px 12px;cursor:pointer;
  background:none;border:0;border-left:2px solid transparent;
  color:inherit;font:inherit;
}
.cf-role:hover{background:${TOKEN.bgLayer2}}
.cf-role:focus-visible{outline:2px solid ${TOKEN.brand};outline-offset:-2px}
.cf-role-on{background:${TOKEN.bgLayer2};border-left-color:${TOKEN.brand}}
.cf-role-top{display:flex;align-items:center;gap:7px}
.cf-role-name{flex:1 1 auto;min-width:0;font-size:12px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cf-role-meta{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:4px;padding-left:25px;font-size:9px}
.cf-role-state{display:inline-flex;align-items:center;gap:5px;min-width:0}
.cf-role-note{margin-top:3px;padding-left:25px;font-size:9px;color:${TOKEN.labelSecondary};overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cf-avatar{
  display:block;flex:none;
  font-family:ui-monospace,SFMono-Regular,'JetBrains Mono','Cascadia Mono',Menlo,Consolas,'Noto Sans SC',monospace;
}
.cf-led{width:8px;height:8px;border-radius:9999px;flex:none;background:currentColor}
.cf-led-pulse{animation:cf-led-pulse 1.5s ease-in-out infinite}
@keyframes cf-led-pulse{
  0%,100%{opacity:1;box-shadow:0 0 6px 1px currentColor}
  50%{opacity:.45;box-shadow:0 0 2px 0 currentColor}
}
.cf-legend{
  flex:none;padding:8px 12px;border-top:1px solid ${TOKEN.borderL1};
  font-size:9px;color:${TOKEN.labelSecondary};display:flex;flex-direction:column;gap:4px;
}
.cf-legend-row{display:flex;align-items:center;justify-content:space-between;gap:8px}

/* -------------------------------------------------------------- pipeline */
.cf-pipe{flex:none;padding:10px 14px 8px;border-bottom:1px solid ${TOKEN.borderL1};background:${TOKEN.bgLayer1}}
.cf-pipe-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:8px}
.cf-pipe-track{display:flex;align-items:center;gap:0;overflow-x:auto;padding-bottom:4px}
.cf-stage{
  position:relative;display:flex;align-items:center;gap:5px;flex:none;
  padding:5px 9px;border-radius:4px;border:1px solid;font-size:10px;white-space:nowrap;
  transition:border-color .3s ease,color .3s ease,background-color .3s ease;
}
.cf-stage-name{max-width:130px;overflow:hidden;text-overflow:ellipsis}
.cf-conn{flex:none;margin:0 2px}
.cf-flow{stroke-dasharray:5 5;animation:cf-flow-dash 1.2s linear infinite}
@keyframes cf-flow-dash{to{stroke-dashoffset:-10}}
.cf-sweep{animation:cf-sweep 4.2s linear infinite;transform-origin:center}
@keyframes cf-sweep{to{transform:rotate(360deg)}}
.cf-pipe-legend{display:flex;flex-wrap:wrap;gap:14px;margin-top:8px;font-size:8px;letter-spacing:.1em;color:${TOKEN.labelSecondary}}
.cf-pipe-legend-item{display:inline-flex;align-items:center;gap:5px}

/* ----------------------------------------------------------- work output */
.cf-work{flex:1 1 auto;min-height:0;display:flex;flex-direction:column}
.cf-work-head{flex:none;display:flex;align-items:center;gap:10px;padding:9px 14px;border-bottom:1px solid ${TOKEN.borderL1}}
.cf-work-avatar{flex:none;display:flex;flex-direction:column;align-items:center;gap:3px}
.cf-work-code{font-size:8px;letter-spacing:.1em;line-height:1;white-space:nowrap}
.cf-work-id{flex:1 1 auto;min-width:0}
.cf-work-name{display:flex;align-items:center;gap:8px;font-size:13px;font-weight:600}
.cf-work-duties{font-size:9px;color:${TOKEN.labelSecondary};margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cf-work-side{flex:none;text-align:right;font-size:9px;color:${TOKEN.labelSecondary};display:flex;flex-direction:column;gap:3px;align-items:flex-end}
.cf-stream{flex:1 1 auto;min-height:0;overflow-y:auto;padding:10px 14px 16px;background:${TOKEN.bgBase}}
.cf-stream-head{font-size:9px;letter-spacing:.22em;color:${TOKEN.labelSecondary};margin-bottom:8px}
.cf-msg{
  border-left:3px solid;border-radius:0 4px 4px 0;padding:5px 8px;margin-bottom:7px;
  background:${TOKEN.bgLayer1};animation:cf-ev-in .35s cubic-bezier(.22,1,.36,1) both;
}
@keyframes cf-ev-in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:translateY(0)}}
.cf-msg-meta{display:flex;align-items:center;gap:8px;font-size:8px;letter-spacing:.1em;color:${TOKEN.labelSecondary};flex-wrap:wrap}
.cf-msg-sender{display:inline-flex;align-items:center;gap:4px;min-width:0}
.cf-msg-body{margin-top:3px;font-size:11.5px;line-height:1.6;white-space:pre-wrap;word-break:break-word;color:${TOKEN.labelPrimary}}
.cf-cursor::after{content:'▊';margin-left:2px;color:${TOKEN.brand};animation:cf-cursor-blink .9s steps(1) infinite}
@keyframes cf-cursor-blink{50%{opacity:0}}
.cf-halt{flex:none;display:flex;align-items:center;gap:10px;padding:7px 14px;border-top:1px solid ${TOKEN.borderL1};font-size:9px;color:${TOKEN.labelSecondary}}
.cf-meter{flex:1 1 auto;height:4px;border-radius:2px;background:${TOKEN.bgLayer2};overflow:hidden;border:1px solid ${TOKEN.borderL1}}
.cf-meter-fill{height:100%;transition:width .5s cubic-bezier(.22,1,.36,1)}

/* ------------------------------------------------------------ right column
   One scroll container holds all three always-on sections. Each header sticks
   to the top of the scrollport while its own rows scroll under it; the section
   boundary supplies the divider so a pinned header still reads as a header. */
.cf-right-scroll{flex:1 1 auto;min-height:0;overflow-y:auto;overflow-x:hidden}
.cf-right-section{display:flex;flex-direction:column;min-width:0}
.cf-right-section + .cf-right-section{border-top:1px solid ${TOKEN.borderL1}}
.cf-right-head{
  position:sticky;top:0;z-index:2;flex:none;display:flex;align-items:center;justify-content:space-between;gap:8px;
  padding:7px 12px;background:${TOKEN.bgLayer1};border-bottom:1px solid ${TOKEN.borderL1};
}
.cf-pad{padding:10px}
.cf-dod-summary{text-align:center;margin-top:12px;font-size:10px;color:${TOKEN.labelSecondary}}

/* --------------------------------------------------------------- evolution */
.cf-evo-stats{display:flex;flex-wrap:wrap;gap:5px;margin-bottom:8px}
.cf-evo-stat{
  padding:2px 7px;border-radius:3px;border:1px solid ${TOKEN.borderL1};
  background:${TOKEN.bgLayer2};font-size:9px;color:${TOKEN.labelSecondary};white-space:nowrap;
}
.cf-evo-stat-recurring{border-color:${wash(TOKEN.warn, 40)};color:${TOKEN.warn}}
.cf-evo-stat-resolved{border-color:${wash(TOKEN.success, 40)};color:${TOKEN.success}}
.cf-lesson-resolved{border-color:${wash(TOKEN.success, 30)}}
.cf-lesson-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:2px;font-size:8px;color:${TOKEN.labelSecondary}}
.cf-lesson-meta .cf-ellipsis{min-width:0;max-width:130px}
.cf-lesson-count{color:${TOKEN.warn};font-weight:700}
.cf-lesson-count-once{color:${TOKEN.labelSecondary};font-weight:400}
.cf-lesson-ok{color:${TOKEN.success};border-color:${wash(TOKEN.success, 45)}}
.cf-evo-empty{padding:10px;border:1px dashed ${TOKEN.borderL1};border-radius:4px;color:${TOKEN.labelSecondary}}
.cf-evo-empty-title{font-size:10px;color:${TOKEN.labelPrimary};margin-bottom:3px}
.cf-evo-empty-body{font-size:9px;line-height:1.65}
.cf-evo-more{font-size:9px;color:${TOKEN.labelSecondary};text-align:center;margin-top:2px}
.cf-card{
  display:flex;align-items:flex-start;gap:9px;padding:7px 9px;border-radius:4px;
  background:${TOKEN.bgLayer2};border:1px solid ${TOKEN.borderL1};margin-bottom:6px;
  animation:cf-ev-in .35s cubic-bezier(.22,1,.36,1) both;
}
.cf-card-main{flex:1 1 auto;min-width:0}
.cf-card-name{font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cf-card-sub{font-size:8px;color:${TOKEN.labelSecondary};margin-top:2px}
.cf-card-num{flex:none;font-size:9px;color:${TOKEN.labelSecondary}}
.cf-ellipsis{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}

/* ---------------------------------------------------------------- empty */
.cf-empty{
  margin:18px 12px;padding:22px 16px;border:1px dashed ${TOKEN.borderL1};border-radius:6px;
  text-align:center;color:${TOKEN.labelSecondary};
}
.cf-empty-title{font-size:11.5px;color:${TOKEN.labelPrimary};margin-bottom:5px}
.cf-empty-body{font-size:10px;line-height:1.7}
.cf-empty-wide{margin:0;border:0;border-radius:0}

/* ------------------------------------------------------------- turn card */
.cf-card-shell{
  margin:8px 0;padding:9px 11px;border-radius:6px;border:1px solid ${TOKEN.borderL1};
  background:${TOKEN.bgLayer1};display:flex;flex-direction:column;gap:7px;
}
.cf-card-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.cf-card-stats{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:9px;color:${TOKEN.labelSecondary}}
/* The sidebar renders the panel row and its button; this package contributes
   the glyph only, so the wrapper carries no interactive affordances of its own
   (no cursor, no hover, no focus ring) — the shell's button owns all three.
   Edge length comes from the owner's requested size, so none is set here. */
.cf-entry-icon{
  display:inline-flex;align-items:center;justify-content:center;position:relative;
  line-height:0;flex:none;
}
.cf-entry-dot{
  position:absolute;top:1px;right:1px;width:6px;height:6px;border-radius:9999px;
  background:currentColor;color:${TOKEN.success};
}

/* ------------------------------------------------------------ responsive */
@container cf (max-width:1180px){
  .cf-body{grid-template-columns:222px minmax(0,1fr)}
  .cf-right{grid-column:1/-1;border-left:0;border-top:1px solid ${TOKEN.borderL1};max-height:44vh}
}
@container cf (max-width:820px){
  .cf-body{grid-template-columns:minmax(0,1fr)}
  .cf-left,.cf-right{border-right:0;border-left:0;border-bottom:1px solid ${TOKEN.borderL1}}
  .cf-left{max-height:34vh}
  .cf-mid{min-height:52vh}
  .cf-right{max-height:48vh}
  .cf-header{gap:10px}
  .cf-actions{width:100%;margin-left:0;justify-content:flex-start}
}
@media (max-width:1180px){
  .cf-body{grid-template-columns:222px minmax(0,1fr)}
  .cf-right{grid-column:1/-1;border-left:0;border-top:1px solid ${TOKEN.borderL1};max-height:44vh}
}
@media (max-width:820px){
  .cf-body{grid-template-columns:minmax(0,1fr)}
  .cf-left,.cf-right{border-right:0;border-left:0;border-bottom:1px solid ${TOKEN.borderL1}}
  .cf-left{max-height:34vh}
  .cf-mid{min-height:52vh}
  .cf-right{max-height:48vh}
  .cf-header{gap:10px}
  .cf-actions{width:100%;margin-left:0;justify-content:flex-start}
}
@media (prefers-reduced-motion:reduce){
  .cf-led-pulse,.cf-flow,.cf-cursor::after,.cf-msg,.cf-card,.cf-sweep{animation:none}
}
`
