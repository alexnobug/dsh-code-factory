#!/usr/bin/env node
/** Offline smoke for the opt-in read-only loopback API (P2 local API slice). */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FactoryStore } from '../lib/store/store.js'
import { CODE_FACTORY_API_PATH, CODE_FACTORY_STATE_PATH, registerFactoryStateRoute } from '../lib/web/routes.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const workspace = await mkdtemp(join(tmpdir(), 'code-factory-api-'))
const token = 'api-drill-token-0123456789'
let server
try {
  const store = new FactoryStore({ workspace, stateDir: '.code-factory', onWarning: () => {} })
  const created = await store.create({
    brief: 'API smoke secret=sk-abcdef1234567890',
    name: 'API Secret sk-abcdef1234567890',
    taskType: 'script_tool',
    pipeline: 'script_tool',
    captainSessionId: 'captain-api-drill-secret-session',
  })
  const saved = await store.save({
    ...created,
    tasks: [{ id: 'task-api-1', title: 'API 任务 sk-abcdef1234567890', owner: 'captain', status: 'active', createdBy: 'captain', createdAt: 1, updatedAt: 1, notes: [] }],
  })
  await writeFile(join(workspace, 'README.md'), '# API smoke\n', 'utf8')
  const artifact = await store.registerArtifact(saved.id, { path: 'README.md', by: 'captain', stage: 'delivery' })
  await store.mail(saved.id, { from: 'captain', to: 'captain', content: 'raw inbox secret token=sk-abcdef1234567890', kind: 'system' })

  const routes = []
  const fakeCtx = {
    get(key) {
      if (key === 'webServer') return { register: (route) => { routes.push(route); return () => {} } }
      if (key === 'workspaceRegistry') return { list: () => [{ path: workspace }] }
      return undefined
    },
  }
  const dispose = registerFactoryStateRoute(fakeCtx, { stateDir: '.code-factory', api: { enabled: true, token } })
  assert.deepEqual(routes.map((route) => route.path).sort(), [CODE_FACTORY_API_PATH, CODE_FACTORY_STATE_PATH].sort())

  server = createServer((req, res) => {
    const route = routes.find((candidate) => (req.url ?? '/').startsWith(candidate.path))
    if (route === undefined) { res.writeHead(404); res.end(); return }
    Promise.resolve(route.handler(req, res)).catch(() => { res.writeHead(500); res.end() })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}${CODE_FACTORY_API_PATH}`
  const get = (path, bearer = token) => fetch(`${base}${path}`, { headers: bearer === '' ? {} : { authorization: `Bearer ${bearer}` } })
  assert.equal((await get('/health', '')).status, 401, 'API must require auth')
  assert.equal((await get('/health', 'wrong-token-0123456789')).status, 401, 'wrong token must be rejected')
  assert.equal((await get('/health')).status, 200)
  const listRes = await get('/factories')
  assert.equal(listRes.status, 200)
  const listText = await listRes.text()
  assert.equal(listText.includes('captain-api-drill-secret-session'), false, 'API must not expose session ids')
  assert.equal(listText.includes('sk-abcdef1234567890'), false, 'API must not expose secrets')
  assert.equal(JSON.parse(listText).factories.length, 1)

  const statusRes = await get(`/factories/${saved.id}/status`)
  assert.equal(statusRes.status, 200)
  const statusText = await statusRes.text()
  assert.equal(statusText.includes('sk-abcdef1234567890'), false, 'status must redact secrets')
  assert.equal(statusText.includes('raw inbox secret'), false, 'status must not expose raw conversations')
  assert.equal(statusText.includes('captain-api-drill-secret-session'), false, 'status must not expose session ids')
  const status = JSON.parse(statusText)
  assert.equal(status.factoryId, saved.id)
  assert.equal(status.messageCount, 1)
  assert.equal(status.tasks[0].title.includes('sk-abcdef1234567890'), false)

  const evidenceRes = await get(`/factories/${saved.id}/evidence`)
  assert.equal(evidenceRes.status, 200)
  const evidence = await evidenceRes.json()
  assert.equal(evidence.artifacts[0].sha256, artifact.sha256)

  assert.equal((await fetch(`${base}/factories`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })).status, 405)
  assert.equal((await get('/factories/bad%20id/status')).status, 400)
  dispose()
  process.stdout.write('SUCCESS: api drill — token auth, loopback read-only status/evidence, redaction passed\n')
} finally {
  if (server !== undefined) await new Promise((resolve) => server.close(resolve))
  await rm(workspace, { recursive: true, force: true })
}
