#!/usr/bin/env node
/**
 * scripts/doctor.mjs — installation self-check for the dsh-code-factory bundle.
 *
 * Answers one question: "is what is sitting on disk a *loadable, consistent*
 * DSH bundle?" It inspects the packaged metadata (package.json,
 * compatibility.json, cordis.patch.yml), the two bundle halves (lib/index.js for
 * the host, lib/client.js for the Web shell) and the installed `@deepseek-ai/*`
 * generation, then prints one OK/FAIL line per item plus a score.
 *
 * Nothing is executed and nothing is mounted: this is a static inspection, so it
 * is safe to run against a profile that is live.
 *
 * Usage
 *   node scripts/doctor.mjs        (or: pnpm run doctor)
 *
 * NOTE: use `pnpm run doctor`, not bare `pnpm doctor` — pnpm ships a built-in
 * `doctor` command that silently shadows a `doctor` script of the same name.
 *
 * Exit codes
 *   0  every item passed
 *   1  at least one item failed (each FAIL prints its own fix hint)
 *   2  not a dsh-code-factory checkout (package.json missing/unreadable)
 *
 * @module dsh-code-factory/scripts/doctor
 */

import { existsSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const rel = (path) => relative(repoRoot, path).split('\\').join('/')
const line = (text) => process.stdout.write(`${text}\n`)

const readText = (path) => readFileSync(path, 'utf8').replace(/^\uFEFF/, '')

function readJson(path) {
  return JSON.parse(readText(path))
}

/* --------------------------------------------------------------- semver-ish */

/**
 * Parse a version into its numeric core. Deliberately ignores prerelease
 * ordering (0.2.0-rc.2 == 0.2.0 numerically) because this is an *installation
 * self-check*, not a resolver: exact declarations are compared as raw strings
 * first, so an rc-pinned peer stays exact.
 */
function parseVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version).trim())
  if (!match) return undefined
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])] }
}

function compareCore(a, b) {
  for (let index = 0; index < 3; index += 1) {
    if (a.core[index] !== b.core[index]) return a.core[index] < b.core[index] ? -1 : 1
  }
  return 0
}

/** Minimal range matcher: `a || b`, `^`, `~`, `>=`, `>`, `<=`, `<`, exact. */
function satisfiesRange(version, range) {
  const wanted = String(version).trim()
  const actual = parseVersion(wanted)
  if (!actual) return false
  return String(range)
    .split('||')
    .map((clause) => clause.trim())
    .filter(Boolean)
    .some((clause) => {
      if (clause === wanted) return true // exact, prerelease included
      if (clause === '*' || clause === '' || clause === 'latest') return true
      const match = /^(\^|~|>=|<=|>|<|=)?\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(clause)
      if (!match) return false
      const operator = match[1] ?? '='
      const bound = { core: [Number(match[2]), Number(match[3] ?? 0), Number(match[4] ?? 0)] }
      const order = compareCore(actual, bound)
      switch (operator) {
        case '^': {
          // Caret: same leftmost non-zero component (npm semantics for 0.x).
          if (bound.core[0] !== 0) return actual.core[0] === bound.core[0] && order >= 0
          if (bound.core[1] !== 0) {
            return actual.core[0] === 0 && actual.core[1] === bound.core[1] && order >= 0
          }
          return order === 0
        }
        case '~':
          return actual.core[0] === bound.core[0] && actual.core[1] === bound.core[1] && order >= 0
        case '>=':
          return order >= 0
        case '>':
          return order > 0
        case '<=':
          return order <= 0
        case '<':
          return order < 0
        default:
          return order === 0
      }
    })
}

/**
 * The package name mounted by `cordis.patch.yml`. Reads the first `name:` entry
 * under the `insert:` block; falls back to any `name:` line. Hand-parsed on
 * purpose — a YAML dependency for one field would be silly.
 */
function patchName(text) {
  const findName = (chunk) => {
    for (const raw of chunk.split(/\r?\n/)) {
      const match = /^\s*name:\s*(['"]?)([^'"#\s]+)\1\s*$/.exec(raw)
      if (match) return match[2]
    }
    return undefined
  }
  const insertIndex = text.search(/^\s*-\s*insert:\s*$/m)
  if (insertIndex >= 0) {
    const underInsert = findName(text.slice(insertIndex))
    if (underInsert) return underInsert
  }
  return findName(text)
}

/* ------------------------------------------------------------------- context */

line('dsh-code-factory - installation doctor')
line(`repo: ${repoRoot}`)
line(`node: ${process.version}`)

const packagePath = join(repoRoot, 'package.json')
if (!existsSync(packagePath)) {
  line(`\n[FAIL] ${rel(packagePath)} not found - this is not a dsh-code-factory checkout`)
  process.exit(2)
}

let pkg
try {
  pkg = readJson(packagePath)
} catch (error) {
  line(`\n[FAIL] ${rel(packagePath)} is not readable JSON: ${error.message}`)
  process.exit(2)
}

line(`package: ${pkg.name}@${pkg.version}`)

const patchRel = pkg.dsh?.bundle?.patch
const patchPath = typeof patchRel === 'string' ? join(repoRoot, patchRel) : undefined
const compatibilityPath = join(repoRoot, 'compatibility.json')
const hostEntry = join(repoRoot, 'lib', 'index.js')
const clientEntry = join(repoRoot, 'lib', 'client.js')

/* -------------------------------------------------------------------- checks */

const checks = [
  {
    title: 'node version satisfies engines.node',
    run() {
      const range = pkg.engines?.node
      if (!range) return { ok: false, detail: 'package.json declares no engines.node', hint: 'declare the supported Node range' }
      const ok = satisfiesRange(process.versions.node, range)
      return {
        ok,
        detail: `node ${process.version} against "${range}"`,
        hint: ok ? undefined : `install Node ${range}`,
      }
    },
  },
  {
    title: 'host bundle lib/index.js exists',
    run() {
      const ok = existsSync(hostEntry)
      return {
        ok,
        detail: rel(hostEntry),
        hint: ok ? undefined : 'run `pnpm build` (the host half is emitted by tsc)',
      }
    },
  },
  {
    title: 'web bundle lib/client.js exists',
    run() {
      const ok = existsSync(clientEntry)
      return {
        ok,
        detail: rel(clientEntry),
        hint: ok ? undefined : 'run `pnpm build` (the web half is emitted by tsdown)',
      }
    },
  },
  {
    title: 'lib/client.js registers on window.__ModuleLoader__',
    run() {
      if (!existsSync(clientEntry)) return { ok: false, detail: 'missing', hint: 'run `pnpm build`' }
      const first = readText(clientEntry).split(/\r?\n/, 1)[0].trim()
      const expected = 'window.__ModuleLoader__.load('
      const ok = first.startsWith(expected)
      return {
        ok,
        detail: first.slice(0, 96),
        hint: ok ? undefined : `first line must start with ${expected} — rebuild with \`pnpm build\``,
      }
    },
  },
  {
    title: 'dsh.bundle.patch target exists',
    run() {
      if (typeof patchRel !== 'string') {
        return { ok: false, detail: 'package.json declares no dsh.bundle.patch', hint: 'declare the bundle patch file' }
      }
      const ok = existsSync(patchPath)
      return {
        ok,
        detail: `${patchRel} (${pkg.dsh?.bundle ? 'dsh.bundle.patch' : '?'})`,
        hint: ok ? undefined : `${patchRel} is missing from the package`,
      }
    },
  },
  {
    title: 'cordis.patch.yml name equals package.json name',
    run() {
      if (!patchPath || !existsSync(patchPath)) {
        return { ok: false, detail: 'patch file unreadable', hint: 'run `pnpm build` / restore cordis.patch.yml' }
      }
      const mounted = patchName(readText(patchPath))
      const ok = mounted === pkg.name
      return {
        ok,
        detail: mounted ? `mounts "${mounted}"` : 'no name: entry found under insert:',
        hint: ok ? undefined : `the mounted name must be the node-resolvable package name "${pkg.name}"`,
      }
    },
  },
  {
    title: 'compatibility.json declares this plugin and a DSH target',
    run() {
      if (!existsSync(compatibilityPath)) {
        return { ok: false, detail: 'compatibility.json missing', hint: 'restore compatibility.json' }
      }
      let compat
      try {
        compat = readJson(compatibilityPath)
      } catch (error) {
        return { ok: false, detail: `not readable JSON: ${error.message}`, hint: 'fix compatibility.json' }
      }
      const problems = []
      if (compat.name !== pkg.name) problems.push(`name "${compat.name}" != "${pkg.name}"`)
      if (!compat.dsh?.target) problems.push('no dsh.target')
      if (!compat.packages || Object.keys(compat.packages).length === 0) problems.push('no packages listed')
      const ok = problems.length === 0
      return {
        ok,
        detail: `dsh ${compat.dsh?.target ?? '?'} · ${Object.keys(compat.packages ?? {}).length} packages`,
        hint: ok ? undefined : problems.join('; '),
      }
    },
  },
  {
    title: 'installed @deepseek-ai/* satisfy the declared versions',
    run() {
      if (!existsSync(compatibilityPath)) {
        return { ok: false, detail: 'compatibility.json missing', hint: 'restore compatibility.json' }
      }
      const compat = readJson(compatibilityPath)
      const declared = Object.entries(compat.packages ?? {}).filter(([name]) => name.startsWith('@deepseek-ai/'))
      if (declared.length === 0) return { ok: false, detail: 'nothing declared', hint: 'declare the @deepseek-ai/* packages' }
      const bad = []
      const absent = []
      for (const [name, spec] of declared) {
        const range = typeof spec === 'string' ? spec : spec?.range
        const modulePath = join(repoRoot, 'node_modules', ...name.split('/'), 'package.json')
        if (!existsSync(modulePath)) {
          absent.push(name)
          continue
        }
        let installed
        try {
          installed = readJson(modulePath).version
        } catch {
          bad.push(`${name} (unreadable)`)
          continue
        }
        if (!range || !satisfiesRange(installed, range)) bad.push(`${name} ${installed} !~ ${range}`)
      }
      const ok = bad.length === 0 && absent.length === 0
      const detail = ok
        ? `${declared.length}/${declared.length} packages match`
        : [...bad, ...absent.map((name) => `${name} not installed`)].join('; ')
      return { ok, detail, hint: ok ? undefined : 'run `pnpm install` (or fix the declared range)' }
    },
  },
]

/* --------------------------------------------------------------------- run */

let passed = 0
const failures = []
for (const [index, item] of checks.entries()) {
  let outcome
  try {
    outcome = item.run()
  } catch (error) {
    outcome = { ok: false, detail: error.message, hint: 'unexpected error while inspecting the installation' }
  }
  const label = `[${outcome.ok ? ' ok ' : 'FAIL'}]`
  line(`  ${label} ${index + 1}. ${item.title}`)
  line(`         ${outcome.detail}`)
  if (outcome.ok) passed += 1
  else {
    failures.push({ title: item.title, hint: outcome.hint })
    if (outcome.hint) line(`         -> ${outcome.hint}`)
  }
}

const total = checks.length
line(`\n${'-'.repeat(66)}`)
if (failures.length === 0) {
  line(`SUCCESS: ${passed}/${total} installation checks passed (${pkg.name}@${pkg.version})`)
  line('next: mount the bundle with `dsh plugin --profile <name> add <this package>`')
  process.exit(0)
}

line(`FAILURE: ${passed}/${total} installation checks passed, ${failures.length} failed`)
for (const failure of failures) line(`  - ${failure.title}${failure.hint ? ` -> ${failure.hint}` : ''}`)
line('next: fix the failing items above, then re-run `node scripts/doctor.mjs`')
process.exit(1)
