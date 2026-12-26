#!/usr/bin/env node
/**
 * dsh-code-factory — read-only local CLI (P2 bridge foundation).
 *
 * Commands:
 *   list                         list factories in the workspace
 *   status [factoryId]           phase, stages, members, tasks, counts (safe projection)
 *   evidence [factoryId]         artifacts with sha256, last gate evidence, DoD, risk audit
 *   --json                       machine-readable output
 *   --workspace <dir>            workspace root (default cwd)
 *   --state-dir <leaf>           state directory (default .code-factory)
 *
 * It never exposes raw member conversations, session ids or secrets. Control
 * operations (plan/approve/gate) and a token-scoped loopback API/MCP server are
 * intentionally not part of this read-only first slice.
 */
import { existsSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
const lib = (rel) => import(pathToFileURL(resolve(here, '..', 'lib', rel)).href)

function parseArgs(argv) {
  const out = { command: 'help', factoryId: undefined, json: false, workspace: process.cwd(), stateDir: '.code-factory', out: undefined }
  const positional = []
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json') out.json = true
    else if (arg === '--workspace') out.workspace = argv[++index] ?? out.workspace
    else if (arg === '--state-dir') out.stateDir = argv[++index] ?? out.stateDir
    else if (arg === '--out') out.out = argv[++index] ?? out.out
    else if (arg === '--help' || arg === '-h') out.command = 'help'
    else if (arg === '--version' || arg === '-v') out.command = 'version'
    else if (!arg.startsWith('-')) positional.push(arg)
  }
  if (positional.length > 0) out.command = positional[0]
  if (positional.length > 1) out.factoryId = positional[1]
  return out
}

const HELP = `dsh-code-factory — read-only local factory CLI

Usage:
  dsh-code-factory list [--workspace <dir>] [--state-dir <leaf>] [--json]
  dsh-code-factory status [factoryId] [--workspace <dir>] [--json]
  dsh-code-factory evidence [factoryId] [--workspace <dir>] [--json]
  dsh-code-factory export [factoryId] [--out <file>] [--workspace <dir>] [--json]
  dsh-code-factory --help | --version

Safe by default: no raw member conversations, session ids, secrets or mutation.
`

function output(args, view, human) {
  if (args.json) process.stdout.write(`${JSON.stringify(view, null, 2)}\n`)
  else process.stdout.write(`${human}\n`)
}

function safeError(error) {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
  return `error: ${error instanceof Error ? error.message : String(error)}${code ? ` (${code})` : ''}`
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const pkg = JSON.parse((await import('node:fs')).readFileSync(resolve(here, '..', 'package.json'), 'utf8'))
  if (args.command === 'version') { output(args, { version: pkg.version }, pkg.version); return }
  if (args.command === 'help' || args.command === undefined) { output(args, { usage: HELP }, HELP); return }
  if (!['list', 'status', 'evidence', 'export'].includes(args.command)) {
    process.stderr.write(`unknown command: ${args.command}\n\n${HELP}`)
    process.exitCode = 2
    return
  }
  const workspace = resolve(args.workspace)
  if (!existsSync(workspace)) throw new Error(`workspace not found: ${workspace}`)
  const [{ FactoryStore }, { redactSecrets }] = await Promise.all([lib('store/store.js'), lib('shared/redact.js')])
  const store = new FactoryStore({ workspace, stateDir: args.stateDir, onWarning: () => {} })
  const safe = (value) => redactSecrets(String(value ?? ''))

  if (args.command === 'list') {
    const rows = await store.list()
    const view = rows.map((row) => ({
      id: row.id, name: safe(row.name), phase: row.phase, taskType: row.taskType, pipeline: row.pipeline,
      updatedAt: row.updatedAt, captainSessionIdPresent: false,
    }))
    output(args, { workspace, factories: view }, view.length === 0 ? '（没有工厂）' : view.map((row) => `${row.id}  ${row.phase.padEnd(9)}  ${row.taskType}  ${safe(row.name)}`).join('\n'))
    return
  }

  const id = args.factoryId ?? (await store.list())[0]?.id
  if (id === undefined) throw new Error('当前工作区没有工厂')
  const state = await store.load(id)
  if (state === undefined) throw new Error(`工厂不存在或已归档: ${id}`)
  const [artifacts, inboxKeys, messages] = await Promise.all([store.listArtifacts(id), store.inboxKeys(id), store.readAllMessages(id, { limit: 1 })])
  let unread = 0
  for (const key of inboxKeys) unread += (await store.listUnread(id, key)).length
  const risk = (state.riskApprovals ?? []).map((row) => ({ at: row.at, operation: row.operation, toolName: row.toolName, code: row.code, level: row.level, outcome: row.outcome, allowed: row.allowed }))
  const qaCounts = { open: 0, expired: 0, answered: 0, cancelled: 0 }
  for (const row of state.qa ?? []) {
    const status = row.status !== 'open' ? row.status : (Date.now() > row.expiresAt ? 'expired' : 'open')
    qaCounts[status] += 1
  }
  const tasks = (state.tasks ?? []).map((task) => ({ id: task.id, title: safe(task.title), owner: task.owner, status: task.status, stage: task.stage, progress: task.progress === undefined ? undefined : safe(task.progress), result: task.result === undefined ? undefined : safe(task.result), notes: task.notes.length }))
  const stageView = state.stages.map((stage) => ({ id: stage.id, status: stage.status, round: stage.round, lastGate: stage.lastGate === undefined ? undefined : { type: stage.lastGate.type, ok: stage.lastGate.ok, at: stage.lastGate.at, detail: safe(stage.lastGate.detail) } }))
  const dodSummary = state.dod.length === 0 ? undefined : { passed: state.dod.filter((row) => row.status === 'passed' || row.ok === true).length, total: state.dod.length }

  if (args.command === 'export') {
    const bundle = {
      schema: 'dsh-code-factory.export/v1',
      exportedAt: new Date().toISOString(),
      factoryId: state.id,
      name: safe(state.name),
      phase: state.phase,
      taskType: state.taskType,
      pipeline: state.pipeline,
      securityTriggered: state.securityTriggered === true,
      privacy: state.privacy === true,
      updatedAt: state.updatedAt,
      stages: stageView,
      members: state.members.map((member) => ({ role: member.role, status: member.status, currentStage: member.currentStage, hasSession: typeof member.sessionId === 'string' && member.sessionId !== '' })),
      dodSummary,
      dod: state.dod.map((row) => ({ id: row.id, label: safe(row.label), ok: row.ok === true, status: row.status, evidence: safe(row.evidence) })),
      tasks,
      qa: qaCounts,
      revisions: (state.revisions ?? []).map((row) => ({ revision: row.revision, at: row.at, briefChanged: row.briefChanged, fromStage: row.fromStage, resetStages: [...row.resetStages], preservedPassed: [...row.preservedPassed], approvalRequired: row.approvalRequired })),
      riskApprovals: risk,
      artifacts: artifacts.map((row) => ({ path: row.path, by: row.by, stage: row.stage, bytes: row.bytes, sha256: row.sha256, at: row.at })),
      unread,
      messageCount: (await store.readAllMessages(id)).length,
    }
    const text = `${JSON.stringify(bundle, null, 2)}\n`
    if (args.out !== undefined) {
      const target = resolve(args.out)
      writeFileSync(target, text, 'utf8')
      output(args, { exported: true, path: target, factoryId: state.id, bytes: Buffer.byteLength(text) }, `已导出安全证据包: ${target}`)
    } else {
      process.stdout.write(text)
    }
    return
  }

  if (args.command === 'status') {
    const view = {
      factoryId: state.id, name: safe(state.name), phase: state.phase, taskType: state.taskType, pipeline: state.pipeline,
      securityTriggered: state.securityTriggered === true, privacy: state.privacy === true, updatedAt: state.updatedAt,
      stages: stageView,
      members: state.members.map((member) => ({ role: member.role, status: member.status, currentStage: member.currentStage, hasSession: typeof member.sessionId === 'string' && member.sessionId !== '' })),
      dod: dodSummary,
      tasks, qa: qaCounts,
      revisions: (state.revisions ?? []).map((row) => ({ revision: row.revision, at: row.at, briefChanged: row.briefChanged, fromStage: row.fromStage, resetStages: [...row.resetStages], preservedPassed: [...row.preservedPassed], approvalRequired: row.approvalRequired })),
      riskApprovals: risk,
      artifacts: artifacts.map((row) => ({ path: row.path, by: row.by, stage: row.stage, bytes: row.bytes, sha256: row.sha256, at: row.at })),
      unread, messageCount: (await store.readAllMessages(id)).length,
    }
    output(args, view, [
      `工厂 ${view.factoryId} · ${view.name} · phase=${view.phase} · ${view.taskType}/${view.pipeline}`,
      `阶段: ${view.stages.map((s) => `${s.id}=${s.status}`).join(' ')}`,
      `成员: ${view.members.map((m) => `${m.role}=${m.status}`).join(' ')}`,
      `任务: ${view.tasks.length} · 提问: ${JSON.stringify(view.qa)} · 风险审批: ${view.riskApprovals.length} · 未读: ${view.unread} · 工件: ${view.artifacts.length}`,
    ].join('\n'))
    return
  }

  const evidence = {
    factoryId: state.id, phase: state.phase,
    artifacts: artifacts.map((row) => ({ path: row.path, by: row.by, stage: row.stage, bytes: row.bytes, sha256: row.sha256, at: row.at })),
    stages: stageView.filter((stage) => stage.lastGate !== undefined),
    dod: state.dod.map((row) => ({ id: row.id, label: safe(row.label), ok: row.ok === true, status: row.status, evidence: safe(row.evidence) })),
    riskApprovals: risk,
  }
  output(args, evidence, [
    `证据 · 工厂 ${evidence.factoryId} · phase=${evidence.phase}`,
    ...evidence.artifacts.map((row) => `- ${row.path}  ${row.bytes}B  sha256=${row.sha256 ?? '（无）'}`),
    ...evidence.stages.map((row) => `- gate ${row.id}: ${row.lastGate.ok ? 'ok' : 'failed'} · ${row.lastGate.detail}`),
    ...evidence.dod.map((row) => `- DoD #${row.id}: ${row.status ?? (row.ok ? 'passed' : 'failed')} · ${row.evidence}`),
    ...evidence.riskApprovals.map((row) => `- risk ${row.toolName} ${row.operation}: ${row.outcome} (${row.code}/${row.level})`),
  ].join('\n'))
}

main().catch((error) => {
  process.stderr.write(`${safeError(error)}\n`)
  process.exitCode = 1
})
