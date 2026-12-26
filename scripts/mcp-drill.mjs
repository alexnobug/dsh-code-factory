#!/usr/bin/env node
/** Offline smoke for the read-only stdio MCP server (P2 bridge). */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const workspace = await mkdtemp(join(tmpdir(), 'code-factory-mcp-'))
try {
  const input = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'drill', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'factory_list', arguments: {} } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'factory_status', arguments: { factoryId: 'ffffffff' } } },
  ].map((message) => JSON.stringify(message)).join('\n') + '\n'
  const result = spawnSync(process.execPath, [join(root, 'scripts', 'factory-mcp.mjs'), '--workspace', workspace], {
    input, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  })
  assert.equal(result.status, 0, result.stderr || 'MCP server exited non-zero')
  const lines = result.stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  const byId = new Map(lines.map((line) => [line.id, line]))
  assert.equal(byId.get(1).result.serverInfo.name, 'dsh-code-factory-mcp')
  assert.equal(byId.get(2).result.tools.length, 3)
  assert.deepEqual(byId.get(2).result.tools.map((tool) => tool.name).sort(), ['factory_evidence', 'factory_list', 'factory_status'])
  const listPayload = JSON.parse(byId.get(3).result.content[0].text)
  assert.deepEqual(listPayload.factories, [])
  assert.equal(byId.get(4).result.isError, true, 'unknown factory must be returned as a tool error')
  assert.equal(lines.some((line) => line.id === null), false)
  process.stdout.write('SUCCESS: mcp drill — initialize, tools/list and read-only tools/call passed\n')
} finally {
  await rm(workspace, { recursive: true, force: true })
}
