#!/usr/bin/env node
/**
 * dsh-code-factory-mcp — minimal read-only MCP server over stdio (P2 bridge).
 *
 * Exposes three safe tools backed by the local read-only CLI:
 *   factory_list, factory_status, factory_evidence.
 * No control/mutation tools, no raw member conversations, no session ids/secrets.
 * stdio framing is one JSON-RPC message per line (MCP stdio transport).
 */
import { execFileSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const cli = join(here, 'factory-cli.mjs')
const argv = process.argv.slice(2)
let defaultWorkspace
let defaultStateDir
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === '--workspace') defaultWorkspace = argv[++i]
  else if (argv[i] === '--state-dir') defaultStateDir = argv[++i]
}

const TOOLS = [
  {
    name: 'factory_list',
    description: 'List code-factory factories in the workspace (safe read-only projection).',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { workspace: { type: 'string', description: 'Workspace root override.' }, stateDir: { type: 'string', description: 'State directory leaf override.' } },
    },
  },
  {
    name: 'factory_status',
    description: 'Read phase, stages, tasks, DoD summary and counts for a factory (no raw conversations/session ids/secrets).',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { factoryId: { type: 'string' }, workspace: { type: 'string' }, stateDir: { type: 'string' } },
    },
  },
  {
    name: 'factory_evidence',
    description: 'Read artifact sha256 hashes, gate evidence, DoD rows and risk audit (safe read-only projection).',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { factoryId: { type: 'string' }, workspace: { type: 'string' }, stateDir: { type: 'string' } },
    },
  },
]

function runCli(command, args = {}) {
  const cliArgs = [cli, command]
  if (typeof args.factoryId === 'string' && args.factoryId.trim() !== '') cliArgs.push(args.factoryId.trim())
  cliArgs.push('--json')
  if (typeof args.workspace === 'string') cliArgs.push('--workspace', args.workspace)
  else if (defaultWorkspace !== undefined) cliArgs.push('--workspace', defaultWorkspace)
  if (typeof args.stateDir === 'string') cliArgs.push('--state-dir', args.stateDir)
  else if (defaultStateDir !== undefined) cliArgs.push('--state-dir', defaultStateDir)
  return JSON.parse(execFileSync(process.execPath, cliArgs, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }))
}

function handle(message) {
  const { id, method, params } = message
  if (method === 'notifications/initialized' || method === 'initialized' || id === undefined) return undefined
  const ok = (result) => ({ jsonrpc: '2.0', id, result })
  const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } })
  try {
    if (method === 'initialize') {
      return ok({
        protocolVersion: typeof params?.protocolVersion === 'string' && params.protocolVersion !== '' ? params.protocolVersion : '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'dsh-code-factory-mcp', version: '0.3.0' },
      })
    }
    if (method === 'ping') return ok({})
    if (method === 'tools/list') return ok({ tools: TOOLS })
    if (method === 'tools/call') {
      const name = params?.name
      const args = params?.arguments ?? {}
      if (!TOOLS.some((tool) => tool.name === name)) {
        return ok({ content: [{ type: 'text', text: `unknown read-only tool: ${String(name)}` }], isError: true })
      }
      const command = name === 'factory_list' ? 'list' : name === 'factory_status' ? 'status' : 'evidence'
      try {
        const data = runCli(command, args)
        return ok({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: data })
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error)
        return ok({ content: [{ type: 'text', text: `factory read failed: ${text}` }], isError: true })
      }
    }
    return fail(-32601, `method not found: ${String(method)}`)
  } catch (error) {
    return fail(-32603, error instanceof Error ? error.message : String(error))
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  if (line.trim() === '') return
  let message
  try { message = JSON.parse(line) } catch { process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })}\n`); return }
  const response = handle(message)
  if (response !== undefined) process.stdout.write(`${JSON.stringify(response)}\n`)
})
rl.on('close', () => process.exit(0))
