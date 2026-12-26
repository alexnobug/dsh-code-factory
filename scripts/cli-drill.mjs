#!/usr/bin/env node
/** Offline smoke for the read-only local CLI (P2 bridge foundation). */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FactoryStore } from '../lib/store/store.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const cli = join(root, 'scripts', 'factory-cli.mjs')
const workspace = await mkdtemp(join(tmpdir(), 'code-factory-cli-'))
try {
  const store = new FactoryStore({ workspace, stateDir: '.code-factory', onWarning: () => {} })
  const created = await store.create({
    brief: 'CLI smoke secret=sk-abcdef1234567890',
    name: 'CLI Secret sk-abcdef1234567890',
    taskType: 'script_tool',
    pipeline: 'script_tool',
    captainSessionId: 'captain-cli-smoke-session',
  })
  const saved = await store.save({
    ...created,
    tasks: [{
      id: 'task-cli-1', title: '检查 CLI 脱敏 sk-abcdef1234567890', owner: 'captain',
      status: 'active', createdBy: 'captain', createdAt: 1, updatedAt: 1, notes: [],
    }],
  })
  await writeFile(join(workspace, 'README.md'), '# CLI smoke\n', 'utf8')
  const artifact = await store.registerArtifact(saved.id, { path: 'README.md', by: 'captain', stage: 'delivery' })
  await store.mail(saved.id, { from: 'captain', to: 'captain', content: 'raw inbox secret token=sk-abcdef1234567890', kind: 'system' })

  const run = (...args) => execFileSync(process.execPath, [cli, ...args, '--workspace', workspace, '--state-dir', '.code-factory'], { encoding: 'utf8' })
  const list = JSON.parse(run('list', '--json'))
  assert.equal(list.factories.length, 1)
  assert.equal(JSON.stringify(list).includes('captain-cli-smoke-session'), false, 'list must not expose session ids')
  assert.equal(JSON.stringify(list).includes('sk-abcdef1234567890'), false, 'list must not expose secrets')

  const status = JSON.parse(run('status', '--json'))
  assert.equal(status.factoryId, saved.id)
  assert.equal(status.name.includes('sk-abcdef1234567890'), false, 'status must redact secrets')
  assert.equal(status.tasks[0].title.includes('sk-abcdef1234567890'), false, 'task title must be redacted')
  assert.equal(JSON.stringify(status).includes('raw inbox secret'), false, 'status must not expose raw conversations')
  assert.equal(status.messageCount, 1)
  assert.equal(status.members.length, 0)

  const evidence = JSON.parse(run('evidence', '--json'))
  assert.equal(evidence.artifacts[0].path, artifact.path)
  assert.equal(evidence.artifacts[0].sha256, artifact.sha256)
  assert.equal(JSON.stringify(evidence).includes('sk-abcdef1234567890'), false, 'evidence must not leak secrets')
  const outFile = join(workspace, 'factory-export.json')
  run('export', '--out', outFile, '--json')
  const exportedText = await readFile(outFile, 'utf8')
  const exported = JSON.parse(exportedText)
  assert.equal(exported.schema, 'dsh-code-factory.export/v1')
  assert.equal(exported.factoryId, saved.id)
  assert.equal(exported.artifacts[0].sha256, artifact.sha256)
  assert.equal(exportedText.includes('sk-abcdef1234567890'), false, 'export must not leak secrets')
  assert.equal(exportedText.includes('captain-cli-smoke-session'), false, 'export must not leak session ids')
  assert.equal(exportedText.includes('raw inbox secret'), false, 'export must not include raw mail')
  const backupRoot = join(workspace, 'backups')
  const backup = JSON.parse(run('backup', saved.id, '--out', backupRoot, '--json'))
  assert.equal(backup.backedUp, true)
  assert.ok(existsSync(join(backup.backupPath, 'manifest.json')))
  assert.ok(existsSync(join(backup.backupPath, 'factory.json')))
  const restoreWorkspace = await mkdtemp(join(tmpdir(), 'code-factory-restore-'))
  try {
    const dry = JSON.parse(execFileSync(process.execPath, [cli, 'restore', backup.backupPath, '--workspace', restoreWorkspace, '--state-dir', '.code-factory', '--json'], { encoding: 'utf8' }))
    assert.equal(dry.verified, true)
    assert.equal(dry.dryRun, true)
    assert.equal(existsSync(join(restoreWorkspace, '.code-factory', saved.id)), false, 'dry-run restore must not write')
    const applied = JSON.parse(execFileSync(process.execPath, [cli, 'restore', backup.backupPath, '--workspace', restoreWorkspace, '--state-dir', '.code-factory', '--apply', '--json'], { encoding: 'utf8' }))
    assert.equal(applied.restored, true)
    const restored = JSON.parse(execFileSync(process.execPath, [cli, 'status', saved.id, '--workspace', restoreWorkspace, '--state-dir', '.code-factory', '--json'], { encoding: 'utf8' }))
    assert.equal(restored.factoryId, saved.id)
    assert.equal(restored.artifacts[0].sha256, artifact.sha256)
    assert.equal(JSON.stringify(restored).includes('sk-abcdef1234567890'), false)
  } finally {
    await rm(restoreWorkspace, { recursive: true, force: true })
  }
  assert.match(run('--help'), /read-only local factory CLI/u)
  process.stdout.write('SUCCESS: cli drill — list/status/evidence/export/backup/restore and redaction passed\n')
} finally {
  await rm(workspace, { recursive: true, force: true })
}
