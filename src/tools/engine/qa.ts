/**
 * engine/qa.ts — controlled member-to-member questions and answers.
 *
 * A question is a durable `FactoryState.qa` record, not free chat: the addressee
 * is a named role, the question has a deadline, a direct/indirect wait cycle is
 * refused, and only the addressee (or either party for cancellation) may close
 * it. Both sides also receive a normal mailbox message so the existing inbox
 * remains the single reading surface.
 *
 * @module dsh-code-factory/tools/engine/qa
 */

import { randomUUID } from 'node:crypto'
import type { FactoryState, QaRecord } from '../../shared/types.js'
import { getStage } from '../../domain/pipeline.js'
import { canonicalRoleId, isRoleId, roleTitle } from '../../domain/roles.js'
import { sendToMember } from '../../runtime/members.js'
import { FactoryToolError, mutateFactory } from '../context.js'
import type { ToolCallContext } from '../context.js'
import { optional, optionalCount, postMail, required, resolveMemberFactory, captainNote, clip } from './plumbing.js'

export type EffectiveQaStatus = 'open' | 'expired' | 'answered' | 'cancelled'

export interface QaRow {
  readonly id: string
  readonly from: string
  readonly to: string
  readonly stage?: string
  readonly question: string
  readonly status: EffectiveQaStatus
  readonly createdAt: number
  readonly expiresAt: number
  readonly answer?: string
  readonly answeredAt?: number
  readonly answeredBy?: string
}

/** Effective status: an open record past its deadline is reported as expired. */
export function effectiveQaStatus(record: QaRecord, now: number): EffectiveQaStatus {
  if (record.status !== 'open') return record.status
  return now > record.expiresAt ? 'expired' : 'open'
}

/** Project the QA ledger for status without mutating an expired row. */
export function qaRows(state: FactoryState, now: number): QaRow[] {
  return (state.qa ?? []).map((record) => ({
    id: record.id,
    from: record.from,
    to: record.to,
    ...(record.stage === undefined ? {} : { stage: record.stage }),
    question: clip(record.question, 800),
    status: effectiveQaStatus(record, now),
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    ...(record.answer === undefined ? {} : { answer: clip(record.answer, 800) }),
    ...(record.answeredAt === undefined ? {} : { answeredAt: record.answeredAt }),
    ...(record.answeredBy === undefined ? {} : { answeredBy: record.answeredBy }),
  }))
}

function activeEdges(records: readonly QaRecord[], now: number): Map<string, Set<string>> {
  const edges = new Map<string, Set<string>>()
  for (const record of records) {
    if (effectiveQaStatus(record, now) !== 'open') continue
    const set = edges.get(record.from) ?? new Set<string>()
    set.add(record.to)
    edges.set(record.from, set)
  }
  return edges
}

/** Would adding from→to close a wait cycle? */
function wouldCycle(records: readonly QaRecord[], from: string, to: string, now: number): boolean {
  const edges = activeEdges(records, now)
  const stack = [to]
  const seen = new Set<string>()
  while (stack.length > 0) {
    const current = stack.pop()
    if (current === undefined || seen.has(current)) continue
    if (current === from) return true
    seen.add(current)
    for (const next of edges.get(current) ?? []) stack.push(next)
  }
  return false
}

export interface AskMemberInput {
  readonly factoryId?: string
  readonly to: string
  readonly question: string
  readonly stage?: string
  readonly ttlMinutes?: number
  readonly requestId?: string
  readonly deliver?: boolean
}

export interface AskMemberResult {
  readonly summary: string
  readonly factoryId: string
  readonly questionId: string
  readonly from: string
  readonly to: string
  readonly stage?: string
  readonly status: EffectiveQaStatus
  readonly createdAt: number
  readonly expiresAt: number
  readonly delivered: boolean
  readonly deliveryError?: string
  readonly messageId: string
  readonly duplicate?: boolean
  readonly nextAction: string
}

/** Ask one member a bounded, durable question. */
export async function askMember(call: ToolCallContext, input: AskMemberInput): Promise<AskMemberResult> {
  const resolved = await resolveMemberFactory(call, input.factoryId)
  const factoryId = resolved.state.id
  const from = resolved.role
  const rawTo = required(input.to, 'to（被提问的成员角色 id）')
  const to = canonicalRoleId(rawTo)
  if (!isRoleId(to) || to === 'router') {
    throw new FactoryToolError(`code-factory: 收件人 ${JSON.stringify(rawTo)} 不是注册成员角色。`)
  }
  if (to === from) throw new FactoryToolError('code-factory: 不能向自己提问。')
  const question = clip(required(input.question, 'question（要问的具体问题）'), 4000).trim()
  if (question === '') throw new FactoryToolError('code-factory: question 不能为空白。')
  const stageRaw = optional(input.stage)
  const stage = stageRaw ?? resolved.stage
  if (stage !== undefined && getStage(resolved.state.pipeline, stage) === undefined) {
    throw new FactoryToolError(`code-factory: 流水线 ${resolved.state.pipeline} 没有阶段 ${stage}。`)
  }
  const ttlMinutes = Math.min(1440, Math.max(1, optionalCount(input.ttlMinutes, 1) ?? 15))
  const requestIdRaw = optional(input.requestId)?.trim()
  const requestId = requestIdRaw === undefined || requestIdRaw === '' ? undefined : requestIdRaw
  const messageId = randomUUID()

  const { value } = await mutateFactory(call, factoryId, async (current) => {
    const target = current.members.find((member) => member.role === to)
    if (target === undefined || typeof target.sessionId !== 'string' || target.sessionId === '') {
      throw new FactoryToolError(`code-factory: 工厂 ${factoryId} 没有已激活的成员 ${to}，不能提问。`)
    }
    const now = call.store.now()
    if (requestId !== undefined) {
      const prior = (current.qa ?? []).find((record) => record.from === from && record.requestId === requestId)
      if (prior !== undefined) return { duplicate: true, record: prior, messageId: prior.askMessageId ?? messageId, now }
    }
    const open = (current.qa ?? []).filter((record) => effectiveQaStatus(record, now) === 'open')
    if (open.length >= 20) {
      throw new FactoryToolError('code-factory: 未关闭的成员提问已达 20 条上限；先回答/取消旧问题或等待超时。')
    }
    if (wouldCycle(current.qa ?? [], from, to, now)) {
      throw new FactoryToolError(
        `code-factory: ${roleTitle(from)} → ${roleTitle(to)} 的提问会形成等待环；请先回答/取消已有提问，或直接向队长上报。`,
      )
    }
    const record: QaRecord = {
      id: `qa-${randomUUID().slice(0, 8)}`,
      from,
      to,
      ...(stage === undefined ? {} : { stage }),
      question,
      createdAt: now,
      expiresAt: now + ttlMinutes * 60_000,
      status: 'open',
      ...(requestId === undefined ? {} : { requestId }),
      askMessageId: messageId,
    }
    Object.assign(current, { qa: [...(current.qa ?? []), record].slice(-200) })
    return { duplicate: false, record, messageId, now }
  })

  const record = value.record
  const status = effectiveQaStatus(record, value.now)
  if (value.duplicate) {
    return {
      summary: `重复提问（requestId=${requestId ?? ''}）已忽略：问题 ${record.id} 已存在，状态 ${status}。`,
      factoryId,
      questionId: record.id,
      from: record.from,
      to: record.to,
      ...(record.stage === undefined ? {} : { stage: record.stage }),
      status,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      delivered: false,
      messageId: value.messageId,
      duplicate: true,
      nextAction: `等待 ${roleTitle(record.to)} 用 factory_answer(questionId="${record.id}", ...) 回答；不要重复提问。`,
    }
  }

  const mailText = [
    `【成员提问 · ${record.id}】`,
    `${roleTitle(record.from)} 向你提问${record.stage === undefined ? '' : `（阶段 ${record.stage}）`}:`,
    record.question,
    `请在 ${new Date(record.expiresAt).toISOString()} 前用 factory_answer(questionId="${record.id}", answer="...") 回答；无法回答可 cancel=true。`,
  ].join('\n')
  let delivered = false
  let deliveryError: string | undefined
  try {
    await postMail(call, factoryId, {
      id: messageId,
      from: record.from,
      to: record.to,
      content: mailText,
      kind: 'handoff',
      ...(record.stage === undefined ? {} : { stage: record.stage }),
      ...(requestId === undefined ? {} : { requestId }),
    })
  } catch (error) {
    deliveryError = `写入邮箱失败: ${error instanceof Error ? error.message : String(error)}`
  }
  const stateAfter = await call.store.load(factoryId)
  const targetMember = stateAfter?.members.find((member) => member.role === record.to)
  if (deliveryError === undefined && input.deliver !== false && targetMember !== undefined && targetMember.sessionId) {
    const send = await sendToMember(call.plugin, call.caller, targetMember, mailText, call.signal, {
      mode: 'queue',
      ...(record.stage === undefined ? {} : { stage: record.stage }),
    })
    delivered = send.ok
    if (!send.ok) deliveryError = send.error
  }
  await captainNote(
    call,
    factoryId,
    `[成员提问] ${roleTitle(from)} → ${roleTitle(to)} · ${record.id}${record.stage === undefined ? '' : `（${record.stage}）`}\n${clip(record.question, 400)}`,
    'system',
    { ...(record.stage === undefined ? {} : { stage: record.stage }) },
  )
  return {
    summary: `已创建提问 ${record.id}：${roleTitle(from)} → ${roleTitle(to)}，状态 ${status}，截止 ${new Date(record.expiresAt).toISOString()}${delivered ? '，已投递' : '，仅写邮箱'}。`,
    factoryId,
    questionId: record.id,
    from: record.from,
    to: record.to,
    ...(record.stage === undefined ? {} : { stage: record.stage }),
    status,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    delivered,
    ...(deliveryError === undefined ? {} : { deliveryError }),
    messageId,
    nextAction: `等待 ${roleTitle(record.to)} 用 factory_answer 回答；问题会出现在对方 factory_inbox。`,
  }
}

export interface AnswerMemberInput {
  readonly factoryId?: string
  readonly questionId: string
  readonly answer?: string
  readonly cancel?: boolean
  readonly requestId?: string
}

export interface AnswerMemberResult {
  readonly summary: string
  readonly factoryId: string
  readonly questionId: string
  readonly from: string
  readonly to: string
  readonly status: EffectiveQaStatus
  readonly answeredBy: string
  readonly delivered: boolean
  readonly deliveryError?: string
  readonly messageId?: string
  readonly duplicate?: boolean
  readonly nextAction: string
}

/** Answer or cancel one open question; only the addressee may answer. */
export async function answerMember(call: ToolCallContext, input: AnswerMemberInput): Promise<AnswerMemberResult> {
  const resolved = await resolveMemberFactory(call, input.factoryId)
  const factoryId = resolved.state.id
  const role = resolved.role
  const questionId = required(input.questionId, 'questionId（factory_ask 返回的提问 id）')
  const cancel = input.cancel === true
  const answer = cancel ? '' : clip(required(input.answer, 'answer（回答内容；或传 cancel=true 取消）'), 4000).trim()
  if (!cancel && answer === '') throw new FactoryToolError('code-factory: answer 不能为空白。')
  const requestIdRaw = optional(input.requestId)?.trim()
  const requestId = requestIdRaw === undefined || requestIdRaw === '' ? undefined : requestIdRaw
  const messageId = randomUUID()

  const { value } = await mutateFactory(call, factoryId, async (current) => {
    const record = (current.qa ?? []).find((item) => item.id === questionId)
    if (record === undefined) throw new FactoryToolError(`code-factory: 工厂 ${factoryId} 没有提问 ${questionId}。`)
    if (requestId !== undefined && record.answerRequestId === requestId) {
      return { duplicate: true, record, messageId: record.answerMessageId ?? messageId, now: call.store.now(), answeredBy: record.answeredBy ?? role }
    }
    if (record.status === 'cancelled') throw new FactoryToolError(`code-factory: 提问 ${questionId} 已取消。`)
    if (record.status === 'answered') throw new FactoryToolError(`code-factory: 提问 ${questionId} 已回答，不能重复回答。`)
    const now = call.store.now()
    if (now > record.expiresAt) throw new FactoryToolError(`code-factory: 提问 ${questionId} 已过期（截止 ${new Date(record.expiresAt).toISOString()}），请重新提问。`)
    if (cancel) {
      if (role !== record.from && role !== record.to) {
        throw new FactoryToolError('code-factory: 只有提问者或被提问者可以取消这次提问。')
      }
      Object.assign(record, {
        status: 'cancelled',
        ...(requestId === undefined ? {} : { answerRequestId: requestId }),
        answerMessageId: messageId,
      })
      return { duplicate: false, record, messageId, now, answeredBy: role }
    }
    if (role !== record.to) {
      throw new FactoryToolError(`code-factory: 只有被提问者 ${record.to} 可以回答提问 ${questionId}。`)
    }
    Object.assign(record, {
      status: 'answered',
      answer,
      answeredAt: now,
      answeredBy: role,
      ...(requestId === undefined ? {} : { answerRequestId: requestId }),
      answerMessageId: messageId,
    })
    return { duplicate: false, record, messageId, now, answeredBy: role }
  })

  const record = value.record
  const status = effectiveQaStatus(record, value.now)
  if (!value.duplicate && !cancel) {
    const mailText = [
      `【成员回答 · ${record.id}】`,
      `${roleTitle(role)} 回答了提问:`,
      record.answer ?? '',
      `原问题（${roleTitle(record.from)} → ${roleTitle(record.to)}）: ${record.question}`,
    ].join('\n')
    try {
      await postMail(call, factoryId, {
        id: value.messageId,
        from: role,
        to: record.from,
        content: mailText,
        kind: 'handoff',
        ...(record.stage === undefined ? {} : { stage: record.stage }),
      })
    } catch {
      /* durable QA answer already saved */
    }
    const stateAfter = await call.store.load(factoryId)
    const asker = stateAfter?.members.find((member) => member.role === record.from)
    if (asker !== undefined && asker.sessionId) {
      await sendToMember(call.plugin, call.caller, asker, mailText, call.signal, {
        mode: 'queue',
        ...(record.stage === undefined ? {} : { stage: record.stage }),
      })
    }
  }
  if (!value.duplicate) {
    await captainNote(
      call,
      factoryId,
      `[成员${cancel ? '取消提问' : '回答'}] ${record.id} · ${roleTitle(role)}（${roleTitle(record.from)} → ${roleTitle(record.to)}）${cancel ? '' : `: ${clip(record.answer ?? '', 400)}`}`,
      'system',
      { ...(record.stage === undefined ? {} : { stage: record.stage }) },
    )
  }
  return {
    summary: value.duplicate
      ? `重复回答（requestId=${requestId ?? ''}）已忽略：提问 ${record.id} 状态 ${status}。`
      : cancel
        ? `已取消提问 ${record.id}（${roleTitle(role)}）。`
        : `已回答提问 ${record.id}：${roleTitle(role)} → ${roleTitle(record.from)}，状态 ${status}。`,
    factoryId,
    questionId: record.id,
    from: record.from,
    to: record.to,
    status,
    answeredBy: value.answeredBy,
    delivered: value.duplicate ? false : !cancel,
    ...(record.answerMessageId === undefined || cancel ? {} : { messageId: record.answerMessageId }),
    ...(value.duplicate ? { duplicate: true } : {}),
    nextAction: cancel
      ? '提问已取消；需要继续澄清时重新 factory_ask。'
      : '回答已发给提问者并写入邮箱；继续当前阶段的工件。',
  }
}
