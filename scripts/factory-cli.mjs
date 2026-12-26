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
import { createHash } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
const lib = (rel) => import(pathToFileURL(resolve(here, '..', 'lib', rel)).href)

function parseArgs(argv) {
  const out = { command: 'help', factoryId: undefined, json: false, workspace: process.cwd(), stateDir: '.code-factory', out: undefined }
  const positional = []
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json') out.json = true
    else if (arg === '--apply') out.apply = true
    else if (arg === '--force') out.force = true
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
  dsh-code-factory backup [factoryId] --out <dir> [--workspace <dir>] [--json]
  dsh-code-factory restore <backupDir> [--workspace <dir>] [--apply] [--force] [--json]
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

async function hashFile(file) {
  const bytes = await readFile(file)
  return { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
}

async function walkFiles(root, base = root) {
  const out = []
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const full = join(root, entry.name)
    if (entry.isDirectory()) out.push(...(await walkFiles(full, base)))
    else if (entry.isFile()) out.push(relative(base, full).split('\\').join('/'))
  }
  return out.sort()
}

function safeRelativePath(value) {
  if (typeof value !== 'string' || value === '' || value.includes('\\') || value.startsWith('/') || value.includes('\0')) return false
  const parts = value.split('/')
  return parts.every((part) => part !== '' && part !== '.' && part !== '..')
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const pkg = JSON.parse((await import('node:fs')).readFileSync(resolve(here, '..', 'package.json'), 'utf8'))
  if (args.command === 'version') { output(args, { version: pkg.version }, pkg.version); return }
  if (args.command === 'help' || args.command === undefined) { output(args, { usage: HELP }, HELP); return }
  if (!['list', 'status', 'evidence', 'export', 'backup', 'restore'].includes(args.command)) {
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

  if (args.command === 'backup') {
    const id = args.factoryId ?? (await store.list())[0]?.id
    if (id === undefined) throw new Error('当前工作区没有工厂')
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?$/.test(id)) throw new Error(`不安全的工厂 id: ${id}`)
    const source = resolve(workspace, args.stateDir, id)
    if (!existsSync(source)) throw new Error(`工厂目录不存在: ${id}`)
    const outRoot = resolve(args.out ?? 'factory-backups')
    const target = resolve(outRoot, id)
    if (existsSync(target)) throw new Error(`备份目标已存在: ${target}（请换一个 --out 目录）`)
    await mkdir(outRoot, { recursive: true })
    await (await import('node:fs/promises')).cp(source, target, { recursive: true, errorOnExist: true, force: false })
    const files = []
    let bytes = 0
    for (const rel of await walkFiles(target)) {
      if (rel === 'manifest.json') continue
      const info = await hashFile(join(target, rel))
      files.push({ path: rel, ...info })
      bytes += info.bytes
    }
    const manifest = { schema: 'dsh-code-factory.backup/v1', createdAt: new Date().toISOString(), factoryId: id, files }
    await writeFile(join(target, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    output(args, { backedUp: true, factoryId: id, backupPath: target, files: files.length, bytes }, `已备份工厂 ${id}: ${target}（${files.length} 文件 / ${bytes} bytes）`)
    return
  }

  if (args.command === 'restore') {
    const backupInput = args.factoryId
    if (backupInput === undefined) throw new Error('restore 需要 <backupDir> 参数')
    const backupDir = resolve(backupInput)
    const manifestPath = join(backupDir, 'manifest.json')
    if (!existsSync(manifestPath)) throw new Error(`备份缺少 manifest.json: ${backupDir}`)
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    if (manifest?.schema !== 'dsh-code-factory.backup/v1' || typeof manifest.factoryId !== 'string' || !Array.isArray(manifest.files)) {
      throw new Error('备份 manifest schema 不受支持或损坏')
    }
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?$/.test(manifest.factoryId)) throw new Error('备份中的 factoryId 不安全')
    for (const file of manifest.files) {
      if (typeof file?.path !== 'string' || !safeRelativePath(file.path)) throw new Error(`备份包含不安全路径: ${String(file?.path)}`)
      const full = join(backupDir, file.path)
      if (!existsSync(full)) throw new Error(`备份缺少文件: ${file.path}`)
      const info = await hashFile(full)
      if (info.sha256 !== file.sha256 || info.bytes !== file.bytes) throw new Error(`备份校验失败: ${file.path}`)
    }
    const target = resolve(workspace, args.stateDir, manifest.factoryId)
    const exists = existsSync(target)
    const summary = { verified: true, dryRun: args.apply !== true, backupDir, factoryId: manifest.factoryId, files: manifest.files.length, target, targetExists: exists }
    if (args.apply !== true) {
      output(args, summary, `备份校验通过（dry-run）：${manifest.files.length} 个文件；目标 ${target}${exists ? ' 已存在（--apply 需加 --force 才会覆盖）' : ''}`)
      return
    }
    if (exists && args.force !== true) throw new Error(`恢复目标已存在: ${target}（如确认覆盖请加 --force）`)
    const stateDirAbs = resolve(workspace, args.stateDir)
    await mkdir(stateDirAbs, { recursive: true })
    const temp = join(stateDirAbs, `.restore-${manifest.factoryId}-${process.pid}-${Date.now()}`)
    try {
      await mkdir(temp, { recursive: true })
      for (const file of manifest.files) {
        const dest = join(temp, file.path)
        await mkdir(dirname(dest), { recursive: true })
        await copyFile(join(backupDir, file.path), dest)
      }
      for (const file of manifest.files) {
        const info = await hashFile(join(temp, file.path))
        if (info.sha256 !== file.sha256 || info.bytes !== file.bytes) throw new Error(`恢复后校验失败: ${file.path}`)
      }
      if (exists) await rm(target, { recursive: true, force: true })
      await rename(temp, target)
    } catch (error) {
      await rm(temp, { recursive: true, force: true }).catch(() => {})
      throw error
    }
    output(args, { ...summary, dryRun: false, restored: true }, `已恢复工厂 ${manifest.factoryId} 到 ${target}（${manifest.files.length} 文件）`)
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
