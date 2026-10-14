#!/usr/bin/env node
/**
 * scripts/verify.mjs — L1 offline verification for dsh-code-factory.
 *
 * Asserts every product promise that can be checked with NO host, NO model and
 * NO network: the pure domain layer (`lib/domain`) and the durable store
 * (`lib/store`) running against a throwaway temp workspace. Node's built-in
 * `node:assert/strict` only — no test framework, no dependency, no config.
 *
 * Sections
 *   A  role registry & routing  iron triangle, security pin, roster cap, trim
 *                               order, unknown roles
 *   B  pipeline integrity       back-edge `failGoto`, registered roles,
 *                               per-stage `maxRounds`, gate params, staffing
 *   C  gate verdicts            checklist / keyword / composite / script / dod,
 *                               pure + total + "no evidence, no verdict"
 *   D  Definition of Done       the 7 machine-checked items, both directions
 *   E  store round-trip         create → load → save → load, mailbox tri-state,
 *                               malformed-JSONL tolerance, path fences, atomic
 *                               write (no temp leftovers), temp self-cleanup
 *   F  lock detach & serialisation
 *                               `runDetachedFromFactoryLocks` clears the
 *                               AsyncLocalStorage held-set for work that wakes
 *                               another session (otherwise that session's first
 *                               mutation is a false `lock_reentry`); FIFO
 *                               serialisation; queue hygiene; a mutant control
 *                               that neutralises detach in a temp copy; plus a
 *                               structural scanner over `src/**` proving every
 *                               session-lifecycle call site is wrapped
 *
 * ⚠️ Sections A–E run against the compiled `lib/` half only. Section F8/F9 read
 * `src/**` on purpose (they audit call sites, which no build artifact preserves):
 * they need a repository checkout, and a missing `src/` fails those checks
 * loudly rather than skipping them.
 *
 * Usage
 *   node scripts/verify.mjs        (or: pnpm verify)
 *
 * Exit codes
 *   0  every check passed
 *   1  at least one check failed
 *   2  build output missing / unreadable → run `pnpm build` first
 *
 * The compiled `lib/` half is the subject under test on purpose: the shipped
 * artifact is what has to behave, so this script never imports `src/`.
 *
 * Console note: this is a UTF-8 stream. On a GBK console some domain strings may
 * render as mojibake; the exit code and the redirected file are unaffected
 * (`node scripts/verify.mjs > verify.log` then open verify.log as UTF-8).
 *
 * @module dsh-code-factory/scripts/verify
 */

import { strict as assert } from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/* ------------------------------------------------------------------ harness */

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const rel = (path) => relative(repoRoot, path).split('\\').join('/')

const stats = { passed: 0, failed: 0, ran: 0 }
const failures = []
/**
 * In-flight async checks.
 *
 * `checkAsync` must be awaited. An un-awaited one keeps running while the
 * script walks on, so its verdict can land after the summary was printed and
 * silently vanish from the count and the exit code — a guard that does not run
 * is worse than no guard, because it reads as green. Section G drains this set
 * and fails when it was not empty, turning that whole failure mode loud.
 */
const inFlightChecks = new Set()
let sectionTitle = '(top)'

const line = (text) => process.stdout.write(`${text}\n`)

function section(title) {
  sectionTitle = title
  line(`\n--- ${title} ---`)
}

function oneLine(value) {
  return String(value)
    .split('\n')
    .map((part) => part.trim())
    .filter(Boolean)
    .join(' | ')
}

function record(name, error) {
  stats.ran += 1
  if (error) {
    stats.failed += 1
    failures.push({ section: sectionTitle, name, error })
    line(`  [FAIL] ${name}`)
    line(`         ${oneLine(error && error.message)}`)
    return
  }
  stats.passed += 1
  line(`  [ ok ] ${name}`)
}

function check(name, fn) {
  try {
    fn()
    record(name)
  } catch (error) {
    record(name, error)
  }
}

async function checkAsync(name, fn) {
  const run = (async () => {
    try {
      await fn()
      record(name)
    } catch (error) {
      record(name, error)
    }
  })()
  inFlightChecks.add(run)
  const settle = () => inFlightChecks.delete(run)
  run.then(settle, settle)
  return run
}

/* --------------------------------------------------- build-output guardrail */

const LIBS = [
  ['lib/domain/index.js', join(repoRoot, 'lib', 'domain', 'index.js'), 'pure domain layer'],
  ['lib/store/store.js', join(repoRoot, 'lib', 'store', 'store.js'), 'durable store'],
  ['lib/store/lock.js', join(repoRoot, 'lib', 'store', 'lock.js'), 'factory lock (detach + queue)'],
]

line('dsh-code-factory - L1 offline verification')
line(`repo: ${repoRoot}`)
line(`node: ${process.version}`)

const missing = LIBS.filter(([, path]) => !existsSync(path))
if (missing.length > 0) {
  line('\n[FAIL] build output missing - nothing to verify')
  for (const [relPath, , what] of missing) line(`       ${relPath}  (${what})`)
  line('')
  line('       Run:  pnpm build        (请先 pnpm build)')
  line('       L1 verification reads the compiled lib/ half on purpose:')
  line('       the shipped artifact is what must behave, not the sources.')
  process.exit(2)
}

let D
let S
let L
try {
  D = await import(pathToFileURL(LIBS[0][1]).href)
  S = await import(pathToFileURL(LIBS[1][1]).href)
  L = await import(pathToFileURL(LIBS[2][1]).href)
} catch (error) {
  line('\n[FAIL] build output unreadable - nothing to verify')
  line(`       ${oneLine(error && error.message)}`)
  line('')
  line('       Run:  pnpm build        (请先 pnpm build)')
  process.exit(2)
}

/**
 * Newest mtime of the L1 subject (domain + store + shared), sources vs build
 * output. Scoped on purpose: other layers of the repo are owned by other
 * workstreams and must not make this script cry wolf.
 */
function newestMtime(root, ext) {
  if (!existsSync(root)) return 0
  let newest = 0
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(ext)) continue
    const path = join(entry.parentPath ?? entry.path ?? root, entry.name)
    try {
      const mtime = statSync(path).mtimeMs
      if (mtime > newest) newest = mtime
    } catch {
      /* a file that vanished mid-scan is not our business */
    }
  }
  return newest
}

const SUBJECT_DIRS = ['domain', 'store', 'shared']
const newestOf = (base, ext) =>
  Math.max(0, ...SUBJECT_DIRS.map((dir) => newestMtime(join(repoRoot, base, dir), ext)))

const srcNewest = newestOf('src', '.ts')
const libNewest = newestOf('lib', '.js')
if (srcNewest > libNewest) {
  line('\n[warn] src/{domain,store,shared} is newer than lib/ - run `pnpm build` to refresh the subject under test')
}

/* ------------------------------------------------------------ shared fixture */

/** Briefs that the router classifies into each of the five families. */
const FAMILY_BRIEFS = {
  web_fullstack: '开发一个企业官网，前端用 React 做网页',
  api_only: '提供 REST API 接口的后端服务，微服务架构',
  data_pipeline: '写一个爬虫做数据清洗的 ETL 数据采集管道',
  ml_model: '训练一个机器学习深度学习模型',
  script_tool: '写一个自动化的小工具脚本',
}

/** The specification's seven mandatory security trigger words, in order. */
const SECURITY_SPEC_WORDS = ['登录', '鉴权', '用户数据', '支付', '密码', 'token', '对外']

/** Artifact reader injected into the pure gate/DoD evaluators. */
const artifactReader = (files) => (path) => files[path]

/** Full evidence for a green DoD audit — no filesystem, no command, all injected. */
function fullDodEvidence() {
  return {
    readFile: artifactReader({
      'PRD.md': '# PRD\n\n## 目标\n做东西\n\n## 验收标准\n- AC-1 能跑\n- AC-2 能停\n',
      'TEST_REPORT.md': '# TEST_REPORT\n\nAC-1 passed\nAC-2 passed\n\n结论: PASS\n',
      'REVIEW.md': '# REVIEW\n\n结论: REJECTED\n\n结论: APPROVED\n',
      'SECURITY_AUDIT.md': '# SECURITY_AUDIT\n\n结论: SEC_PASS\n',
      'README.md': '# README\n\n## 简介\nx\n\n## 安装\nx\n\n## 启动\nx\n\n## 接口一览\nx\n',
      'start.sh': '#!/bin/bash\n',
    }),
    executed: {
      2: { ok: true, exitCode: 0, detail: '12 passed' },
      5: { ok: true, exitCode: 0, detail: 'check ok' },
    },
    git: { commits: ['feat: a', 'feat: b', 'feat: c', 'chore: d'], tags: ['v1.0.0'] },
    securityTriggered: true,
    minCommits: 3,
  }
}

/* --------------------------------------------- A. role registry & routing */

section('A role registry & routing')

check('A1 the 12-job canonical registry self-audits clean', () => {
  const audit = D.validateRoleRegistry()
  assert.deepEqual(audit.errors, [], 'validateRoleRegistry reported errors')
  assert.equal(audit.ok, true)
  assert.equal(D.CANONICAL_ROLE_COUNT, 12)
  assert.equal(D.ROLE_IDS.length, 12, 'canonical roster is not 12 jobs')
  assert.equal(new Set(D.ROLE_IDS).size, 12, 'duplicate canonical role id')
  assert.equal(D.ROLE_IDS.filter((id) => D.isDevRoleId(id)).length > 0, true)
})

check('A2 security job is security_eng; the prototype sec_eng spelling stays an alias', () => {
  assert.equal(D.SECURITY_ROLE_ID, 'security_eng')
  assert.equal(D.canonicalRoleId('sec_eng'), 'security_eng')
  assert.equal(D.canonicalRoleId('SEC_ENG'), 'security_eng')
  assert.equal(D.canonicalRoleId('security_eng'), 'security_eng')
  assert.equal(D.isSecurityRole('sec_eng'), true)
  assert.equal(D.isSecurityRole('security_eng'), true)
  const proto = D.PROTOTYPE_ROLE_ID_ALIASES
  const entries = Object.entries(proto)
  assert.equal(entries.length, 12, 'PROTOTYPE_ROLE_ID_ALIASES must list the 12 prototype ids')
  assert.deepEqual(
    [...new Set(Object.values(proto))].sort(),
    [...D.ROLE_IDS].sort(),
    'PROTOTYPE_ROLE_ID_ALIASES must map onto exactly the 12 canonical jobs',
  )
  assert.equal(proto.sec_eng, 'security_eng')
  for (const [protoId, canonical] of entries) {
    if (protoId === 'sec_eng') continue
    assert.equal(canonical, protoId, `${protoId} must be an identity mapping`)
  }
  assert.deepEqual(
    Object.keys(proto).filter((protoId) => !D.ROLE_IDS.includes(protoId)),
    ['sec_eng'],
    'sec_eng must be the only spelling the prototype table writes differently',
  )
  for (const id of D.ROLE_IDS) {
    assert.equal(D.canonicalRoleId(id), id, `${id} does not normalise to itself`)
  }
})

check('A3 unknown roles do not exist anywhere in the pipeline', () => {
  const bogus = 'wizard_of_oz'
  assert.equal(D.getRole(bogus), undefined)
  assert.equal(D.isRoleId(bogus), false)
  assert.equal(D.isCanonicalRoleId(bogus), false)
  assert.equal(D.isDevRoleId(bogus), false)
  assert.equal(D.isSecurityRole(bogus), false)
  assert.equal(D.isRoleId(D.canonicalRoleId(bogus)), false, 'unknown spelling resolved to a role')
  const roster = D.normaliseRoster(['pm', bogus, 'qa', 'be_dev', 'qa'])
  assert.deepEqual(roster, ['pm', 'qa', 'be_dev'], 'roster was not canonicalised')
  assert.equal(roster.includes(bogus), false)
})

check('A4 every task type ships a default roster that satisfies the iron triangle', () => {
  assert.equal(D.TRIAD_BASE_ROLES.includes('pm'), true)
  assert.equal(D.TRIAD_BASE_ROLES.includes('qa'), true)
  for (const type of D.TASK_TYPES) {
    assert.equal(D.hasIronTriangle(type.team), true, `${type.id}: hasIronTriangle false`)
    assert.deepEqual(D.triadViolations(type.team), [], `${type.id}: default roster misses a corner`)
    assert.equal(
      type.team.filter((role) => D.isDevRoleId(role)).length >= 1,
      true,
      `${type.id}: no *_dev in the default roster`,
    )
    for (const role of type.team) {
      assert.equal(D.isRoleId(role), true, `${type.id} names unregistered role ${role}`)
    }
  }
})

check('A5 routing every family brief yields the triangle + only registered members', () => {
  const seen = new Set()
  for (const [familyId, brief] of Object.entries(FAMILY_BRIEFS)) {
    const decision = D.assembleTeam(brief, D.DEFAULT_MAX_MEMBERS)
    assert.equal(decision.taskType, familyId, `brief for ${familyId} routed to ${decision.taskType}`)
    assert.equal(decision.pipeline, D.getTaskType(familyId).pipeline)
    assert.equal(D.hasPipeline(decision.pipeline), true)
    const team = decision.team
    assert.equal(team.includes('pm'), true, `${familyId}: no pm`)
    assert.equal(team.includes('qa'), true, `${familyId}: no qa`)
    assert.equal(team.some((role) => D.isDevRoleId(role)), true, `${familyId}: no *_dev`)
    assert.deepEqual(D.triadViolations(team), [], `${familyId}: triad violated -> ${team.join('+')}`)
    assert.equal(team.includes(D.ROUTER_ROLE_ID), false, 'the captain hat must never be spawned')
    assert.equal(team.length <= D.DEFAULT_MAX_MEMBERS, true, `${familyId}: over cap`)
    assert.equal(new Set(team).size, team.length, `${familyId}: duplicate member`)
    for (const role of team) {
      assert.equal(D.isCanonicalRoleId(role), true, `${familyId}: unregistered member ${role}`)
    }
    assert.equal(decision.matchedKeywords.length >= 1, true, `${familyId}: no keyword evidence`)
    const matched = D.matchedKeywordsFor(brief, D.getTaskType(familyId))
    assert.equal(matched.length >= 1, true, `${familyId}: matchedKeywordsFor returned nothing`)
    seen.add(decision.taskType)
  }
  for (const familyId of D.REQUIRED_TASK_TYPE_IDS) {
    assert.equal(seen.has(familyId), true, `${familyId} is routable but no brief reached it`)
  }
})

check('A6 the seven security triggers force a pinned security_eng', () => {
  for (const word of SECURITY_SPEC_WORDS) {
    assert.equal(
      D.SECURITY_TRIGGERS.includes(word),
      true,
      `spec trigger ${word} is missing from SECURITY_TRIGGERS`,
    )
    const brief = `请实现 ${word} 的能力`
    assert.equal(D.securitySignal(brief).triggered, true, `securitySignal missed ${word}`)
    const decision = D.assembleTeam(brief, D.DEFAULT_MAX_MEMBERS)
    assert.equal(decision.securityTriggered, true, `${word}: securityTriggered false`)
    assert.equal(
      decision.team.includes(D.SECURITY_ROLE_ID),
      true,
      `${word}: security_eng not injected -> ${decision.team.join('+')}`,
    )
    assert.equal(decision.team.includes('sec_eng'), false, 'the alias leaked into the roster')
  }
  // negative controls: an ordinary brief must not take the security path
  assert.equal(D.securitySignal('把首页配色改成蓝色').triggered, false)
  assert.equal(D.securitySignal('tokenizer 分词器').triggered, false, 'token needs a word boundary')
  assert.equal(D.assembleTeam(FAMILY_BRIEFS.script_tool, 8).securityTriggered, false)
})

check('A7 the roster cap holds and never cuts a triangle corner', () => {
  const brief = `${FAMILY_BRIEFS.web_fullstack}，含登录鉴权`
  for (const cap of [4, 5, 6, 7, 8]) {
    const decision = D.assembleTeam(brief, cap)
    assert.equal(decision.securityTriggered, true, `cap ${cap}: security path lost`)
    assert.equal(decision.team.length <= cap, true, `cap ${cap}: roster is ${decision.team.length}`)
    assert.deepEqual(D.triadViolations(decision.team), [], `cap ${cap}: triangle broken`)
    assert.equal(
      decision.team.includes(D.SECURITY_ROLE_ID),
      true,
      `cap ${cap}: pinned security_eng was trimmed`,
    )
    assert.equal(new Set(decision.team).size, decision.team.length, `cap ${cap}: duplicate member`)
  }
  // A cap below the mandatory floor is reported, never "fixed" by breaking the team.
  const floor = D.teamFloor(true)
  assert.equal(floor, 4)
  const trimmed = D.trimToCap([...D.ROLE_IDS], 2, [D.SECURITY_ROLE_ID])
  assert.equal(trimmed.overCap, true, 'a cap below the floor must report overCap')
  assert.equal(trimmed.team.length >= floor, true, 'floor roster was cut anyway')
  assert.deepEqual(D.triadViolations(trimmed.team), [], 'overCap roster lost the triangle')
  assert.equal(trimmed.team.includes(D.SECURITY_ROLE_ID), true, 'pinned role was trimmed')
})

check('A8 trim order: perf > po > tech_writer first, last *_dev never', () => {
  const roster = ['pm', 'qa', 'be_dev', 'perf', 'po', 'tech_writer']
  const four = D.trimToCap(roster, 4)
  assert.equal(four.trimmed[0], 'perf', `first trim was ${four.trimmed[0]}, expected perf`)
  assert.equal(
    four.trimmed.indexOf('perf') < four.trimmed.indexOf('po'),
    true,
    'po must go after perf',
  )
  assert.equal(four.trimmed.includes('tech_writer'), false, 'a canonical role went before tech_writer')
  assert.equal(four.team.includes('perf'), false)
  assert.equal(four.team.includes('po'), false)
  assert.deepEqual(D.triadViolations(four.team), [], 'trim broke the triangle')
  const three = D.trimToCap(roster, 3)
  assert.deepEqual(three.team.slice().sort(), ['be_dev', 'pm', 'qa'], 'floor roster is wrong')
  assert.equal(three.team.some((role) => D.isDevRoleId(role)), true, 'the last *_dev was cut')
  assert.equal(D.sanitizeCap(0) >= 1, true, 'cap sanitising must never yield 0/negative')
  assert.equal(Number.isInteger(D.sanitizeCap(3.7)), true)
})

/* ------------------------------------------------- B. pipeline integrity */

section('B pipeline integrity')

check('B1 all five templates self-audit clean', () => {
  const audit = D.validateAllPipelines()
  assert.deepEqual(audit.errors, [], 'validateAllPipelines reported errors')
  assert.equal(audit.ok, true)
  assert.equal(D.PIPELINE_IDS.length >= 5, true, 'fewer than five pipeline templates')
  for (const id of D.PIPELINE_IDS) {
    assert.equal(audit.byPipeline[id]?.ok, true, `${id} is not ok`)
    assert.equal(D.hasPipeline(id), true)
  }
})

check('B2 fullstack is the prototype 10-stage order, verbatim', () => {
  assert.equal(D.PROTOTYPE_STAGE_ORDER.length >= 10, true, 'prototype order must list >= 10 stages')
  assert.deepEqual(D.stageIds('fullstack'), [...D.PROTOTYPE_STAGE_ORDER])
  assert.equal(D.getPipeline('fullstack').length >= 10, true, 'fullstack template is short')
  for (const [index, stageId] of D.PROTOTYPE_STAGE_ORDER.entries()) {
    assert.equal(D.stageIndex('fullstack', stageId), index, `${stageId} moved to the wrong position`)
  }
  assert.equal(D.isFinalStage('fullstack', 'document'), true)
  assert.equal(D.nextStageId('fullstack', 'document'), undefined)
})

check('B3 stage ids unique, every stage staffed, every stage has a positive maxRounds', () => {
  for (const id of D.PIPELINE_IDS) {
    const stages = D.getPipeline(id)
    assert.equal(stages.length > 0, true, `${id}: empty template`)
    assert.equal(new Set(stages.map((stage) => stage.id)).size, stages.length, `${id}: duplicate stage id`)
    for (const stage of stages) {
      assert.equal(Number.isInteger(stage.maxRounds), true, `${id}/${stage.id}: maxRounds not an integer`)
      assert.equal(stage.maxRounds > 0, true, `${id}/${stage.id}: maxRounds must be positive`)
      assert.equal(stage.roles.length >= 1, true, `${id}/${stage.id}: no role can work this stage`)
      for (const role of stage.roles) {
        assert.equal(D.isCanonicalRoleId(role), true, `${id}/${stage.id}: unregistered role ${role}`)
        assert.equal(role !== D.ROUTER_ROLE_ID, true, `${id}/${stage.id}: the router is not a member`)
      }
      assert.equal(typeof stage.name === 'string' && stage.name.length > 0, true, `${id}/${stage.id}: no name`)
    }
  }
})

check('B4 every failGoto targets an existing, strictly earlier stage of the same template', () => {
  let edges = 0
  for (const id of D.PIPELINE_IDS) {
    const stages = D.getPipeline(id)
    for (const [index, stage] of stages.entries()) {
      if (stage.failGoto === undefined) continue
      edges += 1
      const target = D.stageIndex(id, stage.failGoto)
      assert.equal(target >= 0, true, `${id}/${stage.id}: failGoto ${stage.failGoto} does not exist`)
      assert.equal(target < index, true, `${id}/${stage.id}: failGoto must be a back-edge`)
    }
  }
  assert.equal(edges >= 3, true, 'the gate-failure back-edges disappeared')
})

check('B5 gate definitions inside the templates are structurally valid', () => {
  for (const id of D.PIPELINE_IDS) {
    for (const stage of D.getPipeline(id)) {
      const audit = D.validateGateDef(stage.gate)
      assert.deepEqual(audit.errors, [], `${id}/${stage.id}: ${audit.errors.join('; ')}`)
      assert.equal(audit.ok, true, `${id}/${stage.id}: gate def invalid`)
      assert.equal(D.GATE_TYPES.includes(stage.gate.type), true, `${id}/${stage.id}: unknown gate type`)
      if (stage.gate.type === 'script' || stage.gate.type === 'dod') {
        assert.equal(D.gateNeedsExecution(stage.gate), true, `${id}/${stage.id}: executable gate lied`)
      }
    }
  }
})

check('B6 every pipeline has a final DoD stage and one human approval gate', () => {
  for (const id of D.PIPELINE_IDS) {
    const stages = D.getPipeline(id)
    const last = stages[stages.length - 1]
    assert.equal(last.gate.type, 'dod', `${id}: last stage must run the DoD audit`)
    assert.equal(
      stages.some((stage) => stage.humanApproval === true),
      true,
      `${id}: no human approval gate`,
    )
  }
})

check('B7 every stage of every template resolves to a real member under cap=8', () => {
  for (const [familyId, brief] of Object.entries(FAMILY_BRIEFS)) {
    const decision = D.assembleTeam(brief, D.DEFAULT_MAX_MEMBERS)
    const stages = D.getPipeline(decision.pipeline)
    const staffing = D.pipelineStaffing(decision.pipeline, decision.team)
    assert.equal(staffing.length, stages.length, `${familyId}: staffing length mismatch`)
    for (const [index, entry] of staffing.entries()) {
      assert.equal(entry.stageId, stages[index].id, 'staffing order drifted from the template')
      assert.equal(entry.assigned.length >= 1, true, `${decision.pipeline}/${entry.stageId}: nobody to dispatch`)
      for (const { required, assigned } of entry.substituted) {
        assert.equal(entry.assigned.includes(assigned), true, `${required}->${assigned} not in assigned`)
      }
    }
  }
})

/* --------------------------------------------------------- C. gate verdicts */

section('C gate verdicts')

check('C1 checklist: a missing required section fails, a full set passes', () => {
  const def = {
    type: 'checklist',
    artifact: 'PRD.md',
    requiredSections: ['目标', '验收标准'],
  }
  const partial = D.evaluateGate(def, {
    readArtifact: artifactReader({ 'PRD.md': '# PRD\n\n## 目标\nx\n' }),
    at: 1,
  })
  assert.equal(partial.ok, false, 'a missing section must fail')
  assert.equal(partial.needsExecution, false, 'a checker has everything it needs here')
  const complete = D.evaluateGate(def, {
    readArtifact: artifactReader({ 'PRD.md': '# PRD\n\n## 目标\nx\n\n## 验收标准\ny\n' }),
    at: 1,
  })
  assert.equal(complete.ok, true, complete.detail)
  assert.equal(D.markdownHeadings('## 目标\n### 明细\n').length, 2)
  assert.deepEqual(D.missingHeadings('## 目标\n', ['目标', '验收标准']), ['验收标准'])
})

check('C2 keyword: the last conclusion line wins', () => {
  const def = {
    type: 'keyword',
    artifact: 'REVIEW.md',
    passWord: D.CONCLUSIONS.reviewPass,
    failWord: D.CONCLUSIONS.reviewFail,
  }
  const roundTrip = D.evaluateGate(def, {
    readArtifact: artifactReader({ 'REVIEW.md': '# REVIEW\n\n结论: REJECTED\n\n结论: APPROVED\n' }),
    at: 1,
  })
  assert.equal(roundTrip.ok, true, `round-2 approval must win: ${roundTrip.detail}`)
  const rejected = D.evaluateGate(def, {
    readArtifact: artifactReader({ 'REVIEW.md': '# REVIEW\n\n结论: REJECTED\n' }),
    at: 1,
  })
  assert.equal(rejected.ok, false, 'a rejected review must not pass')
  const folded = D.evaluateGate(def, {
    readArtifact: artifactReader({ 'REVIEW.md': '结论 :  APPROVED\n' }),
    at: 1,
  })
  assert.equal(folded.ok, true, 'spacing / full-width colon must be folded before matching')
  const silent = D.evaluateGate(def, {
    readArtifact: artifactReader({ 'REVIEW.md': '看起来还行\n' }),
    at: 1,
  })
  assert.equal(silent.ok, false, 'a report with no conclusion must not pass')
  assert.equal(D.scanConclusion('结论: REJECTED\n结论: APPROVED\n', '结论: APPROVED', '结论: REJECTED').verdict, 'pass')
})

check('C3 composite: one failing child fails the whole gate', () => {
  const def = {
    type: 'composite',
    checks: [
      { type: 'checklist', artifact: 'PRD.md', requiredSections: ['目标'] },
      { type: 'keyword', artifact: 'REVIEW.md', passWord: D.CONCLUSIONS.reviewPass },
    ],
  }
  const mixed = D.evaluateGate(def, {
    readArtifact: artifactReader({ 'PRD.md': '## 目标\n', 'REVIEW.md': '结论: REJECTED\n' }),
    at: 1,
  })
  assert.equal(mixed.ok, false, 'a failing child must fail the composite')
  assert.equal(mixed.children.length, 2)
  assert.deepEqual(mixed.children.map((child) => child.ok), [true, false])
  const all = D.evaluateGate(def, {
    readArtifact: artifactReader({ 'PRD.md': '## 目标\n', 'REVIEW.md': '结论: APPROVED\n' }),
    at: 1,
  })
  assert.equal(all.ok, true, all.detail)
})

check('C4 script gate: no evidence means needsExecution, injected result decides', () => {
  const def = { type: 'script', artifact: 'TEST_REPORT.md', run: D.TEST_COMMAND }
  const pending = D.evaluateGate(def, { at: 1 })
  assert.equal(pending.needsExecution, true, 'an unexecuted command cannot be judged')
  assert.deepEqual(pending.pendingCommands, [D.TEST_COMMAND])
  const signature = D.gateCommandSignature(def)
  const ran = D.evaluateGate(def, {
    at: 1,
    executed: { [signature]: { type: 'script', ok: true, detail: '12 passed', exitCode: 0, at: 1 } },
  })
  assert.equal(ran.ok, true, ran.detail)
  const failedRun = D.evaluateGate(def, {
    at: 1,
    executed: { [signature]: { type: 'script', ok: false, detail: '3 failed', exitCode: 1, at: 1 } },
  })
  assert.equal(failedRun.ok, false, 'a non-zero exit must fail the gate')
})

check('C5 dod gate follows the injected DoD results', () => {
  const green = D.evaluateGate({ type: 'dod' }, { at: 1, dod: D.evaluateDod(fullDodEvidence()).results })
  assert.equal(green.ok, true, green.detail)
  const red = D.evaluateGate({ type: 'dod' }, { at: 1, dod: D.evaluateDod({}).results })
  assert.equal(red.ok, false, 'an unproven DoD must not pass the gate')
  const blind = D.evaluateGate({ type: 'dod' }, { at: 1 })
  assert.equal(blind.needsExecution, true, 'a dod gate without DoD results must ask for them')
})

check('C6 gate verdicts are pure and total, and unsafe commands are rejected', () => {
  const def = { type: 'script', artifact: 'TEST_REPORT.md', run: D.TEST_COMMAND }
  assert.deepEqual(D.evaluateGate(def, { at: 7 }), D.evaluateGate(def, { at: 7 }), 'not deterministic')
  for (const type of D.GATE_TYPES) {
    const result = D.evaluateGate({ type }, { at: 1 })
    assert.equal(typeof result.ok, 'boolean', `${type}: no verdict at all`)
    assert.equal(result.type, type)
    assert.equal(typeof result.detail === 'string' && result.detail.length > 0, true, `${type}: no detail`)
  }
  assert.equal(D.isSafeGateCommand(D.TEST_COMMAND), true)
  assert.equal(D.isSafeGateCommand(D.DELIVERY_CHECK_COMMAND), true)
  assert.equal(D.isSafeGateCommand('rm -rf /'), false, 'destructive command accepted')
  assert.equal(D.isSafeGateCommand('npm run build && rm -rf /'), false, 'chained command accepted')
  assert.equal(D.validateGateDef({ type: 'keyword' }).ok, false, 'an incomplete keyword gate must fail')
  assert.equal(D.isSafeArtifactPath('../../etc/passwd'), false, 'path escape accepted')
  assert.equal(D.isSafeArtifactPath('docs/PRD.md'), true)
})

/* ------------------------------------------------------ D. Definition of Done */

section('D Definition of Done')

check('D1 the seven DoD items are defined and self-audit clean', () => {
  const audit = D.validateDodItems()
  assert.deepEqual(audit.errors, [], 'validateDodItems reported errors')
  assert.equal(audit.ok, true)
  assert.equal(D.DOD_ITEMS.length >= 7, true, 'fewer than 7 DoD items')
  assert.equal(D.DOD_TOTAL, 7)
  assert.deepEqual(D.DOD_ITEMS.map((item) => item.id), [1, 2, 3, 4, 5, 6, 7])
  assert.equal(new Set(D.DOD_ITEMS.map((item) => item.id)).size, D.DOD_ITEMS.length)
  for (const item of D.DOD_ITEMS) {
    assert.equal(typeof item.label === 'string' && item.label.length > 0, true, `item ${item.id}: no label`)
    assert.equal(D.getDodItem(item.id)?.kind, item.kind)
    assert.equal(D.getDodItem(item.id).artifact !== undefined || item.kind === 'git', true, `item ${item.id}: no artifact`)
  }
  assert.equal(D.DOD_ITEMS.filter((item) => item.securityOnly === true).length, 1)
})

check('D2 with no evidence the audit invents nothing (only the skipped item passes)', () => {
  const audit = D.evaluateDod({})
  assert.equal(audit.summary.total, 7)
  assert.equal(audit.summary.ok, false, 'an evidence-free audit must not be green')
  assert.equal(audit.summary.failed + audit.summary.pending > 0, true, 'no failure and nothing pending?')
  for (const item of audit.results) {
    if (item.ok === true) {
      assert.equal(item.skipped, true, `item ${item.id} passed without evidence`)
      assert.equal(item.needsExecution, false)
    } else {
      assert.equal(
        item.needsExecution === true || item.evidence.length > 0,
        true,
        `item ${item.id} failed without an explanation`,
      )
    }
  }
  const owed = D.pendingDodCommands()
  assert.equal(owed.includes(D.TEST_COMMAND), true, 'the pytest command must be owed')
  assert.equal(owed.includes(D.DELIVERY_CHECK_COMMAND), true, 'the delivery self-check must be owed')
})

check('D3 full evidence turns the audit green, 7/7', () => {
  const audit = D.evaluateDod(fullDodEvidence())
  assert.equal(audit.summary.ok, true, `DoD failed: ${audit.summary.missing.join('; ')}`)
  assert.equal(audit.summary.passed, 7)
  assert.equal(audit.summary.failed, 0)
  assert.equal(audit.summary.pending, 0)
  assert.equal(audit.summary.skipped, 0)
  assert.deepEqual(audit.summary.missing, [])
  for (const item of audit.results) {
    assert.equal(item.needsExecution, false, `item ${item.id} still pending`)
    assert.equal(item.ok, true, `item ${item.id}: ${item.evidence}`)
  }
})

check('D4 the security-only item is skipped (not failed) without the security path', () => {
  const evidence = { ...fullDodEvidence(), securityTriggered: false }
  const audit = D.evaluateDod(evidence)
  assert.equal(audit.summary.ok, true, audit.summary.missing.join('; '))
  assert.equal(audit.summary.skipped, 1)
  const securityItem = audit.results.find((item) => item.id === 4)
  assert.equal(securityItem.skipped, true)
  assert.equal(securityItem.ok, true)
  // ...and a failing security audit on the security path is fatal
  const broken = fullDodEvidence()
  broken.readFile = artifactReader({
    'SECURITY_AUDIT.md': '# SECURITY_AUDIT\n\n结论: SEC_FAIL\n',
    'PRD.md': '# PRD\n\n## 验收标准\n- AC-1\n',
    'TEST_REPORT.md': 'AC-1 ok\n',
    'REVIEW.md': '结论: APPROVED\n',
    'README.md': '## 简介\n## 安装\n## 启动\n## 接口一览\n',
    'start.sh': '#!/bin/bash\n',
  })
  const red = D.evaluateDod(broken)
  assert.equal(red.summary.ok, false, 'SEC_FAIL must fail the DoD audit')
  assert.equal(red.summary.failed >= 1, true)
  // crossref: an acceptance id with no test case must fail item 1
  const uncovered = fullDodEvidence()
  uncovered.readFile = artifactReader({
    'PRD.md': '# PRD\n\n## 验收标准\n- AC-1\n- AC-2\n',
    'TEST_REPORT.md': 'AC-1 ok\n',
    'REVIEW.md': '结论: APPROVED\n',
    'SECURITY_AUDIT.md': '结论: SEC_PASS\n',
    'README.md': '## 简介\n## 安装\n## 启动\n## 接口一览\n',
    'start.sh': '#!/bin/bash\n',
  })
  const crossref = D.evaluateDod(uncovered)
  assert.equal(crossref.results.find((item) => item.id === 1).ok, false, 'AC-2 went unchecked')
  assert.deepEqual(D.extractAcceptanceIds('AC-1 AC-2 AC-2 AC-10'), ['AC-1', 'AC-2', 'AC-10'])
})

/* ----------------------------------------------------------- E. store round-trip */

section('E store round-trip (throwaway temp workspace)')

const tmpRoot = await mkdtemp(join(tmpdir(), 'code-factory-verify-'))
const store = new S.FactoryStore({ workspace: tmpRoot, stateDir: '.code-factory' })
let created

try {
  await checkAsync('E1 create -> load round-trips the whole record', async () => {
    const decision = D.assembleTeam(FAMILY_BRIEFS.web_fullstack, D.DEFAULT_MAX_MEMBERS)
    created = await store.create({
      brief: FAMILY_BRIEFS.web_fullstack,
      taskType: decision.taskType,
      pipeline: decision.pipeline,
      captainSessionId: 'session-verify-1',
      securityTriggered: decision.securityTriggered,
      members: decision.team,
      stages: D.stageIds(decision.pipeline),
    })
    assert.equal(store.root, join(tmpRoot, '.code-factory'))
    assert.equal(await store.exists(created.id), true, 'the factory dir was not created')
    const loaded = await store.load(created.id)
    assert.deepEqual(loaded, created, 'load() did not return what create() wrote')
    assert.deepEqual(loaded.members.map((member) => member.role), decision.team)
    assert.deepEqual(loaded.stages.map((stage) => stage.id), [...D.stageIds(decision.pipeline)])
    assert.equal(loaded.phase, 'staged')
    assert.equal(await store.load('ffffffff'), undefined, 'a missing factory must load as undefined')
  })

  await checkAsync('E2 save -> load persists the mutation and never rewinds updatedAt', async () => {
    const loaded = await store.loadOrThrow(created.id)
    const saved = await store.save({ ...loaded, phase: 'running' })
    assert.equal(saved.phase, 'running')
    const reread = await store.loadOrThrow(created.id)
    assert.equal(reread.phase, 'running', 'the phase change was lost')
    assert.equal(reread.updatedAt >= reread.createdAt, true, 'updatedAt went backwards')
    assert.deepEqual(reread.members, loaded.members, 'save() clobbered unrelated fields')
    const summaries = await store.list()
    assert.equal(summaries.length, 1)
    assert.equal(summaries[0].id, created.id)
    assert.equal(summaries[0].phase, 'running')
    assert.equal(summaries[0].memberCount, created.members.length)
    assert.equal(summaries[0].stageCount, created.stages.length)
  })

  await checkAsync('E3 mailbox append -> read round-trip, tri-state pending/delivered/read', async () => {
    const message = await store.mail(created.id, {
      from: 'captain',
      to: 'pm',
      content: '开工：先出 PRD',
      kind: 'dispatch',
      stage: 'requirement',
    })
    assert.equal(S.mailboxStatus(message), 'pending', 'a fresh line starts pending')
    assert.deepEqual(await store.inboxKeys(created.id), ['pm'])
    let inbox = await store.readMailbox(created.id, 'pm')
    assert.equal(inbox.length, 1)
    assert.deepEqual(
      { id: inbox[0].id, from: inbox[0].from, to: inbox[0].to, content: inbox[0].content, kind: inbox[0].kind },
      { id: message.id, from: 'captain', to: 'pm', content: '开工：先出 PRD', kind: 'dispatch' },
    )
    assert.equal((await store.listUnread(created.id, 'pm')).length, 1)
    assert.equal(await store.markDelivered(created.id, 'pm', 'all'), 1)
    inbox = await store.readMailbox(created.id, 'pm')
    assert.equal(S.mailboxStatus(inbox[0]), 'delivered')
    assert.equal(await store.markRead(created.id, 'pm', [message.id]), 1)
    inbox = await store.readMailbox(created.id, 'pm')
    assert.equal(S.mailboxStatus(inbox[0]), 'read')
    assert.equal(inbox[0].readAt >= inbox[0].deliveredAt, true, 'readAt must not precede deliveredAt')
    assert.deepEqual(await store.listUnread(created.id, 'pm'), [])
    const feed = await store.readAllMessages(created.id)
    assert.equal(feed.length, 1)
    assert.equal(feed[0].id, message.id)
    assert.equal((await store.readMailbox(created.id, 'nobody')).length, 0, 'a missing inbox is empty')
  })

  await checkAsync('E4 a malformed JSONL line is skipped and survives rewrites verbatim', async () => {
    await store.mail(created.id, { from: 'captain', to: 'qa', content: '准备验收', kind: 'dispatch' })
    const file = store.mailboxFile(created.id, 'qa')
    const good = await readFile(file, 'utf8')
    const brokenLine = '{"id": "truncated"'
    await writeFile(file, `${brokenLine}\n${good}`, 'utf8')
    const seen = []
    const messages = await store.readMailbox(created.id, 'qa', {
      onMalformedLine: (info) => seen.push(info),
    })
    assert.equal(seen.length, 1, 'the malformed line was not reported')
    assert.equal(seen[0].line, 1, 'wrong line number reported')
    assert.equal(seen[0].raw, brokenLine)
    assert.equal(seen[0].file, file)
    assert.equal(messages.length, 1, 'the good line must still be readable')
    assert.equal(messages[0].content, '准备验收')
    assert.equal(await store.markDelivered(created.id, 'qa', 'all'), 1)
    const after = await readFile(file, 'utf8')
    assert.equal(after.includes(brokenLine), true, 'a rewrite dropped the malformed line (data loss)')
    assert.equal(after.trimEnd().split('\n').length, 2, `unexpected line count: ${after}`)
    assert.equal((await store.readMailbox(created.id, 'qa'))[0].deliveredAt > 0, true)
  })

  await checkAsync('E5 artifacts.json registry round-trips', async () => {
    const record = await store.registerArtifact(created.id, {
      path: 'README.md',
      by: 'devops',
      stage: 'document',
      bytes: 42,
    })
    assert.deepEqual({ path: record.path, by: record.by, stage: record.stage, bytes: record.bytes }, {
      path: 'README.md',
      by: 'devops',
      stage: 'document',
      bytes: 42,
    })
    assert.deepEqual(await store.listArtifacts(created.id), [record])
    assert.deepEqual(await store.readStageArtifacts(created.id, 'document'), [record])
    assert.deepEqual(await store.readStageArtifacts(created.id, 'implement'), [])
    assert.deepEqual(await store.readStageArtifacts(created.id), [record])
  })

  await checkAsync('E6 path fences reject traversal, clobbering and escaping artifacts', async () => {
    assert.equal(S.isSafeKey('..'), false)
    assert.equal(S.isSafeKey('pm'), true)
    assert.equal(S.isSafeFactoryId('..'), false)
    assert.equal(S.isSafeFactoryId('ffffffff'), true)
    assert.equal(S.sanitizeKey('../../etc/passwd').includes('/'), false, 'sanitizeKey kept a separator')
    assert.equal(S.sanitizeKey('../../etc/passwd').includes('..'), false, 'sanitizeKey kept a dot-dot')
    assert.equal(store.mailboxKey('../../evil'), 'evil')
    assert.throws(() => store.factoryDir('..'), (error) => error.constructor.name === 'FactoryPathError')
    assert.throws(() => store.factoryDir('a/b'), (error) => error.constructor.name === 'FactoryPathError')
    await assert.rejects(
      () => store.registerArtifact(created.id, { path: '../outside.md', by: 'pm', stage: 'requirement' }),
      (error) => error.constructor.name === 'FactoryPathError',
    )
    await assert.rejects(
      () =>
        store.create({
          brief: 'clobber attempt',
          taskType: 'script_tool',
          pipeline: 'lightweight',
          captainSessionId: 'session-verify-1',
          members: ['pm'],
          stages: ['requirement'],
          id: created.id,
        }),
      (error) => error.constructor.name === 'FactoryStoreError',
    )
    assert.deepEqual(await store.inboxKeys(created.id), ['pm', 'qa'])
  })

  await checkAsync('E7 atomic writes leave no temp file behind, archive/remove work', async () => {
    const entries = (await readdir(store.factoryDir(created.id))).sort()
    assert.deepEqual(entries, ['artifacts.json', 'factory.json', 'inbox'], `stray files: ${entries.join(', ')}`)
    const moved = await store.archive(created.id)
    assert.equal(moved.method === 'rename' || moved.method === 'copy', true)
    assert.equal(existsSync(store.factoryDir(created.id)), false, 'the live dir survived archiving')
    assert.equal(existsSync(store.archiveDir(created.id)), true, 'the archive dir is missing')
    const archived = await store.list({ archived: true })
    assert.equal(archived.length, 1)
    assert.equal(archived[0].archived, true)
    assert.deepEqual(await store.list(), [])
    assert.equal(await store.remove(created.id, { archived: true }), true)
    assert.equal(existsSync(store.archiveDir(created.id)), false)
    assert.equal(await store.remove(created.id, { archived: true }), false, 'removing twice must be a no-op')
  })
} finally {
  await rm(tmpRoot, { recursive: true, force: true })
}

check('E8 the temp workspace is cleaned up (no leftovers)', () => {
  assert.equal(existsSync(tmpRoot), false, `temp workspace still on disk: ${tmpRoot}`)
})

/* --------------------------------- F. lock detach & serialisation ---------- */

/*
 * Why this section exists
 *
 * `withFactoryLock` detects re-entry through an `AsyncLocalStorage` held-set.
 * A locked window that awaits work which *starts, wakes or tears down another
 * session* (member spawn, prompt delivery, interrupt, drain) would leak that
 * held-set into the session's async lineage, so that session's first factory
 * mutation would be rejected as a `lock_reentry` it never caused.
 * `runDetachedFromFactoryLocks(fn)` runs `fn` with the held-set cleared and
 * restores the caller's context on the way out. Removing it is a silent
 * regression: nothing else in the suite notices, and it only shows up as a
 * member dying on a lock error at runtime. Section F is the guard.
 *
 * F1-F3 are the same three checks the mutant control (F7) replays against a
 * temp copy with detach neutralised, so "the assertions can fail" is asserted
 * by the suite itself, not just by a human running an injection once.
 */

section('F lock detach & serialisation')

const LOCK_SLEEP = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Keys this section uses; F6 asserts none of them leaks back into the table. */
const F_LOCK_PREFIX = 'verify:t22:'
const fLockKey = (name) => `${F_LOCK_PREFIX}${name}`

/**
 * The client contract of `lib/store/lock.js`, written against the module as a
 * parameter so the very same checks can be replayed against a mutant copy.
 * `detachDependent` marks the checks that MUST fail once detach is neutralised.
 */
const MECHANISM_CHECKS = [
  {
    name: 'detach empties the held set for the wrapper body - across awaits - and restores the caller',
    detachDependent: true,
    async run(lock) {
      const key = fLockKey('detach')
      await lock.withFactoryLock(key, async () => {
        assert.equal(lock.isFactoryLockHeld(key), true, 'the locked window must hold its key')
        assert.deepEqual(lock.factoryLockHeldKeys(), [key])
        const seen = await lock.runDetachedFromFactoryLocks(async () => {
          const immediate = lock.factoryLockHeldKeys()
          await LOCK_SLEEP(5)
          return { immediate, afterAwait: lock.factoryLockHeldKeys() }
        })
        assert.deepEqual(seen.immediate, [], 'held set must be empty inside the detached body')
        assert.deepEqual(seen.afterAwait, [], 'detach must survive an await inside the body')
        assert.deepEqual(lock.factoryLockHeldKeys(), [key], 'caller context must come back on exit')
      })
      assert.deepEqual(lock.factoryLockHeldKeys(), [], 'no held context may leak out of the window')
    },
  },
  {
    name: 'work woken inside the lock window can take the same key (no false re-entry)',
    detachDependent: true,
    async run(lock) {
      const key = fLockKey('woken')
      let woken
      await lock.withFactoryLock(key, async () => {
        woken = lock.runDetachedFromFactoryLocks(() =>
          lock.withFactoryLock(key, async () => {
            await LOCK_SLEEP(2)
            return 'woken'
          }),
        )
      })
      const settled = await woken.then(
        (value) => ({ value }),
        (error) => ({ error }),
      )
      assert.equal(
        settled.error,
        undefined,
        `the woken task must not be rejected — a rejection here is a FALSE re-entry: ${settled.error?.name} ${settled.error?.message}`,
      )
      assert.equal(settled.value, 'woken', 'the woken task must acquire the key after the holder releases')
      assert.equal(await lock.withFactoryLock(key, async () => 'reusable'), 'reusable')
    },
  },
  {
    name: 'control: the same woken work WITHOUT detach is a false re-entry (the wrapper is load-bearing)',
    detachDependent: false,
    async run(lock) {
      const key = fLockKey('nodetach')
      let captured
      await lock.withFactoryLock(key, async () => {
        captured = lock.withFactoryLock(key, async () => 'never').then(
          () => null,
          (error) => error,
        )
        await captured
      })
      const error = await captured
      assert.equal(error?.name, 'FactoryLockReentryError', `expected a loud re-entry, got ${String(error)}`)
      assert.equal(error?.code, 'lock_reentry')
      assert.equal(error?.key, key)
    },
  },
]

for (const [index, mechanism] of MECHANISM_CHECKS.entries()) {
  await checkAsync(`F${index + 1} ${mechanism.name}`, () => mechanism.run(L))
}

await checkAsync('F4 detach is transparent: value and throw pass through, context survives a throw', async () => {
  assert.equal(L.runDetachedFromFactoryLocks(() => 42), 42, 'sync return value must pass through')
  assert.equal(await L.runDetachedFromFactoryLocks(async () => 'ok'), 'ok', 'async return value must pass through')
  const boom = new Error('detach-transparency')
  assert.throws(() => L.runDetachedFromFactoryLocks(() => { throw boom }), (error) => error === boom)
  const key = fLockKey('transparent')
  await L.withFactoryLock(key, async () => {
    await assert.rejects(() => L.runDetachedFromFactoryLocks(async () => { throw boom }), (error) => error === boom)
    assert.equal(L.isFactoryLockHeld(key), true, 'a throw inside the wrapper must not clear the caller context')
  })
})

await checkAsync('F5 same-key work is serialised FIFO, never overlaps, and a rejecting task keeps the queue usable', async () => {
  const key = fLockKey('fifo')
  let inside = 0
  let maxInside = 0
  const order = []
  const delays = [12, 2, 8, 0, 4]
  const tasks = delays.map((ms, index) =>
    L.withFactoryLock(key, async () => {
      inside += 1
      maxInside = Math.max(maxInside, inside)
      order.push(index)
      await LOCK_SLEEP(ms)
      inside -= 1
      if (index === 3) throw new Error('task 3 fails on purpose')
      return index
    }),
  )
  const settled = await Promise.allSettled(tasks)
  assert.equal(maxInside, 1, 'two same-key tasks ran concurrently')
  assert.deepEqual(order, [0, 1, 2, 3, 4], 'the queue is not FIFO')
  assert.deepEqual(
    settled.map((entry) => entry.status),
    ['fulfilled', 'fulfilled', 'fulfilled', 'rejected', 'fulfilled'],
    'a rejecting task must not poison later tasks',
  )
  assert.equal(await L.withFactoryLock(key, async () => 'still usable'), 'still usable')
})

await checkAsync('F6 no leaked queue entry and no held context after every scenario above', async () => {
  // The queue bookkeeping (`pending -= 1`, entry deletion) runs in a `.then()`
  // on the task's own settled promise, i.e. one microtask *after* the awaiting
  // caller resumes. Flush a macrotask so this check measures the steady state
  // instead of racing the bookkeeping.
  await LOCK_SLEEP(0)
  assert.deepEqual(L.factoryLockHeldKeys(), [], 'a held key leaked out of the F section')
  const stats = L.factoryLockQueueStats().filter((entry) => entry.key.startsWith(F_LOCK_PREFIX))
  assert.deepEqual(stats, [], `leaked lock queue entries: ${JSON.stringify(stats)}`)
  assert.deepEqual(
    L.factoryLockQueueKeys().filter((entry) => entry.key.startsWith(F_LOCK_PREFIX)),
    [],
    'a queue entry was never deleted',
  )
})

await checkAsync('F7 control: neutralising detach in a throwaway copy fails exactly the detach-dependent checks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'code-factory-detach-'))
  try {
    for (const file of ['lock.js', 'state.js']) {
      await copyFile(join(repoRoot, 'lib', 'store', file), join(dir, file))
    }
    const lockPath = join(dir, 'lock.js')
    const original = await readFile(lockPath, 'utf8')
    const anchor = 'return held.run(DETACHED_LOCK_CONTEXT, fn);'
    assert.equal(
      original.includes(anchor),
      true,
      `injection anchor not found in lib/store/lock.js — this control must be kept in sync with the implementation (expected: ${anchor})`,
    )
    await writeFile(lockPath, original.replace(anchor, 'return fn();'), 'utf8')
    const mutant = await import(pathToFileURL(lockPath).href)

    const failed = []
    for (const mechanism of MECHANISM_CHECKS) {
      try {
        await mechanism.run(mutant)
      } catch {
        failed.push(mechanism.name)
      }
    }
    const expected = MECHANISM_CHECKS.filter((mechanism) => mechanism.detachDependent).map((mechanism) => mechanism.name)
    assert.equal(expected.length >= 2, true, 'fewer than two detach-dependent checks: the guard is too thin')
    assert.deepEqual(
      [...failed].sort(),
      [...expected].sort(),
      `a mutant without detach must fail exactly the detach-dependent checks; failed=[${failed.join(' | ')}] expected=[${expected.join(' | ')}]`,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/*
 * Structural scanner (F8/F9)
 *
 * The behavioural checks above prove the *mechanism* works. They cannot prove
 * the codebase still *uses* it: a new `await deliverToMember(...)` added inside
 * a locked window without the wrapper would keep every F1-F7 check green. This
 * scanner closes that hole by auditing call sites in the source tree.
 *
 * Rule: every call site of a session-lifecycle operation must sit inside a
 * `runDetachedFromFactoryLocks(...)` span, and so must every raw
 * `ctx.subagents.*` / `ctx.agents.*` call outside the module that implements the
 * wrappers (`src/runtime/compat.ts`, whose own host calls inherit the detach
 * context established by its callers).
 *
 * The lexer below is a pragmatic code-mask (comments, strings and template
 * literals are not code), not a TypeScript parser. F9's controls are what keep
 * it honest: they prove it *detects* an unwrapped call and that removing any one
 * existing wrapper is reported, so a scanner that sees nothing cannot pass.
 */

const DETACH_WRAPPER = 'runDetachedFromFactoryLocks'
/** Host session-lifecycle surface that MUST be wrapped (bare import names). */
const DETACH_REQUIRED_CALLEES = [
  'startWithLenientFilter', // starts a continuable child session
  'deliverToMember', // wakes a member with a prompt
  'interruptMemberTurn', // tears down an in-flight member turn
  'drainMemberChildren', // settles member children
]
/** Module implementing the wrappers: its own host calls are not call sites. */
const WRAPPER_IMPLEMENTATION = 'src/runtime/compat.ts'

/** 1 = the character is real code, 0 = comment / string body. */
function codeMask(text) {
  const mask = new Uint8Array(text.length)
  let state = 'code'
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]
    const c2 = text[i + 1]
    if (state === 'code') {
      if (c === '/' && c2 === '/') { state = 'line'; continue }
      if (c === '/' && c2 === '*') { state = 'block'; continue }
      if (c === "'") state = 'sq'
      else if (c === '"') state = 'dq'
      else if (c === '`') state = 'tq'
      else mask[i] = 1
      continue
    }
    if (state === 'line') { if (c === '\n') state = 'code'; continue }
    if (state === 'block') { if (c === '*' && c2 === '/') { i += 1; state = 'code' } ; continue }
    if (state === 'sq' || state === 'dq') {
      if (c === '\\') { i += 1; continue }
      if ((state === 'sq' && c === "'") || (state === 'dq' && c === '"')) state = 'code'
      continue
    }
    if (state === 'tq') { if (c === '\\') { i += 1; continue } if (c === '`') state = 'code' }
  }
  return mask
}

const lineIndexAt = (text, index) => text.slice(0, index).split('\n').length

/** `[start, end]` of every `runDetachedFromFactoryLocks(...)` call, balanced-paren. */
function detachWrapperSpans(text, mask) {
  const spans = []
  const re = new RegExp(`\\b${DETACH_WRAPPER}\\s*\\(`, 'g')
  let match
  while ((match = re.exec(text)) !== null) {
    if (!mask[match.index]) continue
    let depth = 0
    for (let i = match.index + match[0].length - 1; i < text.length; i += 1) {
      if (!mask[i]) continue
      if (text[i] === '(') depth += 1
      else if (text[i] === ')') {
        depth -= 1
        if (depth === 0) { spans.push([match.index, i]); break }
      }
    }
  }
  return spans
}

/** Audits one in-memory snapshot: `{ callSites, violations, wrapperSpans }`. */
function scanDetachCoverage(entries) {
  const callSites = []
  const violations = []
  const wrapperCount = { total: 0 }
  for (const { path, text } of entries) {
    const mask = codeMask(text)
    const spans = detachWrapperSpans(text, mask)
    wrapperCount.total += spans.length
    wrapperCount[path] = spans.length
    const covered = (index) => spans.some(([start, end]) => index > start && index < end)

    for (const callee of DETACH_REQUIRED_CALLEES) {
      const re = new RegExp(`(?<![\\w$.])${callee}\\s*\\(`, 'g')
      let match
      while ((match = re.exec(text)) !== null) {
        if (!mask[match.index]) continue
        const before = text.slice(Math.max(0, match.index - 48), match.index)
        if (/function\s+(async\s+)?$/.test(before)) continue // declaration, not a call
        const site = { path, line: lineIndexAt(text, match.index), callee }
        callSites.push(site)
        if (!covered(match.index)) violations.push({ ...site, reason: `outside ${DETACH_WRAPPER}(...)` })
      }
    }

    if (path === WRAPPER_IMPLEMENTATION) continue
    const hostRe = /ctx\.(subagents|agents)\.\w+\s*\(/g
    let hostMatch
    while ((hostMatch = hostRe.exec(text)) !== null) {
      if (!mask[hostMatch.index]) continue
      const site = { path, line: lineIndexAt(text, hostMatch.index), callee: hostMatch[0].replace(/\s*\($/, '') }
      callSites.push(site)
      if (!covered(hostMatch.index)) {
        violations.push({ ...site, reason: `raw host session call outside ${DETACH_WRAPPER}(...)` })
      }
    }
  }
  return { callSites, violations, wrapperCount }
}

/** `src/**​/*.ts(x)` as in-memory snapshots; unreadable files are reported, not skipped. */
async function readSourceTree() {
  const paths = []
  const walk = (dir) => {
    for (const entry of readdirSync(join(repoRoot, dir), { withFileTypes: true })) {
      const child = `${dir}/${entry.name}`
      if (entry.isDirectory()) walk(child)
      else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) paths.push(child)
    }
  }
  walk('src')

  const entries = []
  const unreadable = []
  for (const path of paths) {
    try {
      const text = await readFile(join(repoRoot, path), 'utf8')
      entries.push({ path, text, mtimeMs: statSync(join(repoRoot, path)).mtimeMs })
    } catch (error) {
      unreadable.push({ path, message: String((error && error.message) || error) })
    }
  }
  return { entries, unreadable }
}

/**
 * Removes the wrapper around the first call site of `callee` (balanced rewrite,
 * in memory only). Used by F9 to prove the scanner reports a missing wrapper.
 */
function unwrapFirstCallSite(text, callee) {
  const mask = codeMask(text)
  const spans = detachWrapperSpans(text, mask)
  const re = new RegExp(`(?<![\\w$.])${callee}\\s*\\(`, 'g')
  let match
  while ((match = re.exec(text)) !== null) {
    if (!mask[match.index]) continue
    const before = text.slice(Math.max(0, match.index - 48), match.index)
    if (/function\s+(async\s+)?$/.test(before)) continue
    const span = spans.find(([start, end]) => match.index > start && match.index < end)
    if (!span) return { text, removed: false }
    const [start, end] = span
    const inner = text.slice(start + DETACH_WRAPPER.length + 1, end)
    return { text: text.slice(0, start) + inner + text.slice(end + 1), removed: true }
  }
  return { text, removed: false }
}

await checkAsync('F8 src/ has no session-lifecycle call site outside a detach wrapper', async () => {
  // §6.3: the tree is shared with concurrent writers, so re-read once before
  // reporting anything; only a violation that survives both reads is a verdict.
  const evaluate = async () => {
    const snapshot = await readSourceTree()
    return { ...scanDetachCoverage(snapshot.entries), unreadable: snapshot.unreadable, entries: snapshot.entries }
  }
  let result = await evaluate()
  const newest = result.entries.reduce((acc, entry) => (entry.mtimeMs > acc.mtimeMs ? entry : acc), { path: '-', mtimeMs: 0 })
  line(`  scanned ${result.entries.length} source files, ${result.callSites.length} call sites, ${result.wrapperCount.total} wrappers`)
  line(`  newest scanned file: ${newest.path} @ ${new Date(newest.mtimeMs).toISOString()}`)
  if (result.unreadable.length > 0 || result.violations.length > 0) {
    await LOCK_SLEEP(200)
    const reread = await evaluate()
    assert.deepEqual(reread.unreadable, [], `source files unreadable: ${JSON.stringify(reread.unreadable)}`)
    assert.deepEqual(
      reread.violations,
      [],
      `first read: ${JSON.stringify(result.violations)} — re-read: ${JSON.stringify(reread.violations)}`,
    )
    result = reread
  }
  assert.deepEqual(result.unreadable, [], `source files unreadable: ${JSON.stringify(result.unreadable)}`)
  assert.deepEqual(
    result.violations,
    [],
    `unwrapped session-lifecycle call sites: ${result.violations.map((v) => `${v.path}:${v.line} ${v.callee} (${v.reason})`).join('; ')}`,
  )
  assert.equal(
    result.callSites.length >= DETACH_REQUIRED_CALLEES.length,
    true,
    `the scanner only saw ${result.callSites.length} call sites — it is not looking at the real tree (vacuous scan)`,
  )
})

check('F9 scanner controls: an unwrapped call is detected, and each real wrapper is load-bearing', () => {
  const membersPath = 'src/runtime/members.ts'
  const absolute = join(repoRoot, membersPath)
  assert.equal(existsSync(absolute), true, `${membersPath} is missing — this check audits the source tree`)
  const members = readFileSync(absolute, 'utf8')

  // green control: the untouched file is clean
  assert.deepEqual(scanDetachCoverage([{ path: membersPath, text: members }]).violations, [])

  // anti-vacuity: every guarded callee must really appear in the tree
  const seen = new Set(scanDetachCoverage([{ path: membersPath, text: members }]).callSites.map((site) => site.callee))
  for (const callee of DETACH_REQUIRED_CALLEES) {
    assert.equal(
      seen.has(callee),
      true,
      `${callee} is guarded by this scanner but appears nowhere in ${membersPath} — keep the list in sync with the code`,
    )
  }

  // positive detection: a synthetic unwrapped call must be reported
  const synthetic = `${members}\nconst injected = await startWithLenientFilter(() => 1)\n`
  const syntheticViolations = scanDetachCoverage([{ path: membersPath, text: synthetic }]).violations
  assert.equal(syntheticViolations.length, 1, `synthetic unwrapped call not reported: ${JSON.stringify(syntheticViolations)}`)
  assert.equal(syntheticViolations[0].callee, 'startWithLenientFilter')

  // negative controls: dropping any one wrapper is reported, with no collateral
  // noise (startWithLenientFilter also covers the raw host call it wraps).
  const expected = { deliverToMember: 1, interruptMemberTurn: 1, drainMemberChildren: 1, startWithLenientFilter: 2 }
  for (const [callee, count] of Object.entries(expected)) {
    const { text, removed } = unwrapFirstCallSite(members, callee)
    assert.equal(removed, true, `no wrapper found around ${callee} — the mutation could not be applied`)
    const found = scanDetachCoverage([{ path: membersPath, text }]).violations
    assert.equal(found.length, count, `removing the wrapper around ${callee} reported ${found.length} violation(s), expected ${count}`)
    assert.equal(
      found.some((violation) => violation.callee === callee),
      true,
      `the reported violation does not name ${callee}: ${JSON.stringify(found)}`,
    )
  }
})

/* ------------------------------------------------- G. harness self-check ---- */

section('G harness self-check')

/*
 * Every `checkAsync(...)` must be awaited (see `inFlightChecks`). If one was
 * not, drain it so its verdict is still counted, then fail loudly: a guard
 * whose verdict can land after the summary reads as green while never running.
 */
const floatedChecks = inFlightChecks.size
if (floatedChecks > 0) {
  line(`  [note] ${floatedChecks} async check(s) were still in flight — draining before the summary`)
  await Promise.allSettled([...inFlightChecks])
}

check('G1 no checkAsync(...) verdict escaped the summary (every call site is awaited)', () => {
  assert.equal(
    floatedChecks,
    0,
    `${floatedChecks} async check(s) were still running when the run reached the summary — await them, ` +
      'otherwise their verdict never reaches the exit code',
  )
})

/* ------------------------------------------------------------------ summary */

line(`\n${'-'.repeat(66)}`)
if (stats.failed === 0) {
  line(`SUCCESS: ${stats.passed}/${stats.ran} checks passed - L1 offline verification green`)
  line('sections: A routing | B pipeline | C gates | D DoD | E store | F lock detach & serialisation')
  line(`subject: ${rel(LIBS[0][1])} + ${rel(LIBS[1][1])} + ${rel(LIBS[2][1])}`)
  process.exit(0)
}

line(`FAILURE: ${stats.failed}/${stats.ran} checks failed`)
for (const failure of failures) {
  line(`  - [${failure.section}] ${failure.name}`)
  line(`      ${oneLine(failure.error && failure.error.message)}`)
}
line('\nFirst failure, full stack:')
line(String((failures[0].error && failures[0].error.stack) || failures[0].error))
process.exit(1)
