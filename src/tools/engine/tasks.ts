/**
 * engine/tasks.ts — explicit in-stage tasks / shared todos (`factory_task`).
 *
 * Tasks are durable `FactoryState.tasks` records, not inferred from chat. A
 * member or the captain can create one, the owner/creator/captain can update
 * status/progress/result, and a note from someone else is delivered to the
 * owner's mailbox. The captain can list all tasks; members see the same shared
 * board for their factory.
 *
 * @module dsh-code-factory/tools/engine/tasks
 */

import { randomUUID } from 'node:crypto'
import type { FactoryState, FactoryTaskRecord, FactoryTaskStatus } from '../../shared/types.js'
import { getStage } from '../../domain/pipeline.js'
import { canonicalRoleId, isRoleId, roleTitle } from '../../domain/roles.js'
import { sendToMember } from '../../runtime/members.js'
import { FactoryToolError, loadFactory, mutateFactory, requireFactoryId } from '../context.js'
import type { ToolCallContext } from '../context.js'
import {
  optional,
  postMail,
  required,
  clip,
  findMemberFactoryForCall,
  findCaptainFactoryForCall,
} from './plumbing.js'

const TASK_STATUSES: readonly FactoryTaskStatus[] = ['active', 'review', 'blocked', 'done', 'cancelled']
const TASK_TRANSITIONS: Readonly<Record<FactoryTaskStatus, readonly FactoryTaskStatus[]>> = {
  active: ['review', 'blocked', 'done', 'cancelled'],
  review: ['active', 'blocked', 'done', 'cancelled'],
  blocked: ['active', 'review', 'done', 'cancelled'],
  done: ['active', 'review', 'cancelled'],
  cancelled: [],
}

export interface TaskNoteRow {
  readonly id: string
  readonly at: number
  readonly by: string
  readonly text: string
}

export interface TaskRow {
  readonly id: string
  readonly title: string
  readonly stage?: string
  readonly owner: string
  readonly status: FactoryTaskStatus
  readonly progress?: string
  readonly result?: string
  readonly createdBy: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly notes: TaskNoteRow[]
}

export function taskRows(state: FactoryState): TaskRow[] {
  return (state.tasks ?? []).map((task) => ({
    id: task.id,
    title: task.title,
    ...(task.stage === undefined ? {} : { stage: task.stage }),
    owner: task.owner,
    status: task.status,
    ...(task.progress === undefined ? {} : { progress: task.progress }),
    ...(task.result === undefined ? {} : { result: task.result }),
    createdBy: task.createdBy,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    notes: task.notes.map((note) => ({ id: note.id, at: note.at, by: note.by, text: note.text })),
  }))
}

interface TaskActor {
  readonly state: FactoryState
  readonly actor: string
  readonly isCaptain: boolean
  readonly stage?: string
}

async function resolveTaskActor(call: ToolCallContext, factoryIdInput: unknown): Promise<TaskActor> {
  const explicit = optional(factoryIdInput)
  if (explicit !== undefined) {
    const state = await loadFactory(call, requireFactoryId(explicit))
    if (state.captainSessionId === call.callerId) return { state, actor: 'captain', isCaptain: true }
    const member = state.members.find((candidate) => candidate.sessionId === call.callerId)
    if (member !== undefined) {
      return {
        state,
        actor: canonicalRoleId(member.role),
        isCaptain: false,
        ...(member.currentStage === undefined ? {} : { stage: member.currentStage }),
      }
    }
    throw new FactoryToolError(`code-factory: 当前会话 ${call.callerId} 既不是工厂 ${state.id} 的队长也不是成员。`)
  }
  const memberFactory = await findMemberFactoryForCall(call)
  if (memberFactory !== undefined) {
    const member = memberFactory.member
    return {
      state: memberFactory.state,
      actor: canonicalRoleId(member.role),
      isCaptain: false,
      ...(member.currentStage === undefined ? {} : { stage: member.currentStage }),
    }
  }
  const captainState = await findCaptainFactoryForCall(call)
  if (captainState !== undefined) return { state: captainState, actor: 'captain', isCaptain: true }
  throw new FactoryToolError('code-factory: 当前会话不属于任何工厂（既不是队长也不是成员）。')
}

export interface TaskActionInput {
  readonly factoryId?: string
  readonly action: string
  readonly taskId?: string
  readonly title?: string
  readonly owner?: string
  readonly stage?: string
  readonly status?: string
  readonly progress?: string
  readonly result?: string
  readonly note?: string
  readonly requestId?: string
}

export interface TaskActionResult {
  readonly summary: string
  readonly factoryId: string
  readonly action: string
  readonly task?: TaskRow
  readonly tasks?: TaskRow[]
  readonly counts?: { readonly total: number; readonly active: number; readonly review: number; readonly blocked: number; readonly done: number; readonly cancelled: number }
  readonly messageId?: string
  readonly delivered?: boolean
  readonly deliveryError?: string
  readonly duplicate?: boolean
  readonly nextAction: string
}

function assertStatus(value: unknown): FactoryTaskStatus {
  const status = String(value) as FactoryTaskStatus
  if (!TASK_STATUSES.includes(status)) {
    throw new FactoryToolError(`code-factory: 未知任务状态 ${JSON.stringify(value)}。可用: ${TASK_STATUSES.join('、')}。`)
  }
  return status
}

function assertOwner(state: FactoryState, raw: string): string {
  const owner = canonicalRoleId(raw)
  if (!isRoleId(owner) || owner === 'router' || !state.members.some((member) => member.role === owner)) {
    throw new FactoryToolError(`code-factory: 任务负责人 ${JSON.stringify(raw)} 不是本工厂编制内的角色。`)
  }
  return owner
}

function assertStage(state: FactoryState, raw: string): string {
  if (getStage(state.pipeline, raw) === undefined) {
    throw new FactoryToolError(`code-factory: 流水线 ${state.pipeline} 没有阶段 ${raw}。`)
  }
  return raw
}

/** Create/update/list explicit tasks. */
export async function manageTasks(call: ToolCallContext, input: TaskActionInput): Promise<TaskActionResult> {
  const action = required(input.action, 'action（create / update / list）').trim()
  if (action !== 'create' && action !== 'update' && action !== 'list') {
    throw new FactoryToolError('code-factory: factory_task action 只能是 create / update / list。')
  }
  const resolved = await resolveTaskActor(call, input.factoryId)
  const factoryId = resolved.state.id
  const now = call.store.now()

  if (action === 'list') {
    const filterStage = optional(input.stage)
    const filterStatus = optional(input.status) === undefined ? undefined : assertStatus(input.status)
    let tasks = taskRows(resolved.state)
    if (filterStage !== undefined) tasks = tasks.filter((task) => task.stage === filterStage)
    if (filterStatus !== undefined) tasks = tasks.filter((task) => task.status === filterStatus)
    const counts = { total: tasks.length, active: 0, review: 0, blocked: 0, done: 0, cancelled: 0 }
    for (const task of tasks) counts[task.status] += 1
    return {
      summary: `任务板（工厂 ${factoryId}）：共 ${tasks.length} 项（active ${counts.active} / review ${counts.review} / blocked ${counts.blocked} / done ${counts.done} / cancelled ${counts.cancelled}）。`,
      factoryId,
      action,
      tasks,
      counts,
      nextAction: tasks.length === 0 ? '用 factory_task(action="create", title="…") 建立本阶段的交付物清单。' : '按任务状态推进；更新用 factory_task(action="update", taskId="…", status="…", progress="…")。',
    }
  }

  if (action === 'create') {
    const title = clip(required(input.title, 'title（任务标题）'), 240).trim()
    if (title === '') throw new FactoryToolError('code-factory: title 不能为空白。')
    const ownerRaw = optional(input.owner)
    if (resolved.isCaptain && ownerRaw === undefined) {
      throw new FactoryToolError('code-factory: 队长创建任务必须指定 owner（本工厂编制内的成员角色）。')
    }
    const stageInput = optional(input.stage)
    const stage = stageInput ?? resolved.stage
    if (stage !== undefined) assertStage(resolved.state, stage)
    const initialStatus = input.status === undefined ? 'active' : assertStatus(input.status)
    if (initialStatus === 'cancelled') throw new FactoryToolError('code-factory: 新任务不能直接以 cancelled 创建；请创建后取消。')
    const requestIdRaw = optional(input.requestId)?.trim()
    const requestId = requestIdRaw === undefined || requestIdRaw === '' ? undefined : requestIdRaw
    const noteText = optional(input.note) === undefined ? undefined : clip(optional(input.note) ?? '', 2000).trim()
    const noteId = randomUUID()

    const { value } = await mutateFactory(call, factoryId, async (current) => {
      if (requestId !== undefined) {
        const prior = (current.tasks ?? []).find((task) => task.createdBy === resolved.actor && task.requestId === requestId)
        if (prior !== undefined) return { duplicate: true as const, task: prior, noteTarget: undefined as string | undefined }
      }
      const owner = ownerRaw === undefined ? resolved.actor : assertOwner(current, ownerRaw)
      if (!current.members.some((member) => member.role === owner)) {
        throw new FactoryToolError(`code-factory: 任务负责人 ${owner} 不在当前编制。`)
      }
      const timestamp = call.store.now()
      const task: FactoryTaskRecord = {
        id: `task-${randomUUID().slice(0, 8)}`,
        title,
        ...(stage === undefined ? {} : { stage }),
        owner,
        status: initialStatus,
        ...(optional(input.progress) === undefined ? {} : { progress: clip(optional(input.progress) ?? '', 2000) }),
        notes: noteText === undefined || noteText === '' ? [] : [{ id: noteId, at: timestamp, by: resolved.actor, text: noteText }],
        ...(requestId === undefined ? {} : { requestId }),
        createdBy: resolved.actor,
        createdAt: timestamp,
        updatedAt: timestamp,
      }
      Object.assign(current, { tasks: [...(current.tasks ?? []), task].slice(-500) })
      return { duplicate: false as const, task, noteTarget: noteText === undefined || noteText === '' ? undefined : owner }
    })

    let messageId: string | undefined
    let delivered = false
    let deliveryError: string | undefined
    if (!value.duplicate && value.noteTarget !== undefined && value.noteTarget !== resolved.actor) {
      const mail = `【任务备注 · ${value.task.id}】${roleTitle(resolved.actor)} 在任务「${value.task.title}」上留言:\n${noteText ?? ''}`
      messageId = randomUUID()
      try {
        await postMail(call, factoryId, { id: messageId, from: resolved.actor, to: value.noteTarget, content: mail, kind: 'handoff', ...(stage === undefined ? {} : { stage }) })
      } catch (error) {
        deliveryError = `写入邮箱失败: ${error instanceof Error ? error.message : String(error)}`
      }
      const targetMember = value.duplicate ? undefined : (await call.store.load(factoryId))?.members.find((member) => member.role === value.noteTarget)
      if (deliveryError === undefined && targetMember?.sessionId) {
        const send = await sendToMember(call.plugin, call.caller, targetMember, mail, call.signal, { mode: 'queue', ...(stage === undefined ? {} : { stage }) })
        delivered = send.ok
        if (!send.ok) deliveryError = send.error
      }
    }
    return {
      summary: value.duplicate
        ? `重复任务创建（requestId=${requestId}）已忽略：任务 ${value.task.id} 已存在。`
        : `已创建任务 ${value.task.id}「${value.task.title}」：owner=${value.task.owner}，状态 ${value.task.status}${value.task.stage === undefined ? '' : `，阶段 ${value.task.stage}`}。`,
      factoryId,
      action,
      task: taskRows({ ...resolved.state, tasks: [value.task] })[0],
      ...(value.duplicate ? { duplicate: true } : {}),
      ...(messageId === undefined ? {} : { messageId }),
      ...(messageId === undefined ? {} : { delivered }),
      ...(deliveryError === undefined ? {} : { deliveryError }),
      nextAction: `用 factory_task(action="update", taskId="${value.task.id}", status="review|done", progress="…") 更新；用户备注会进入负责人收件箱。`,
    }
  }

  // update
  const taskId = required(input.taskId, 'taskId（任务 id）').trim()
  const hasStatus = input.status !== undefined
  const hasProgress = input.progress !== undefined
  const hasResult = input.result !== undefined
  const hasNote = input.note !== undefined
  const hasOwner = input.owner !== undefined
  if (!hasStatus && !hasProgress && !hasResult && !hasNote && !hasOwner) {
    throw new FactoryToolError('code-factory: update 至少给出 status / progress / result / note / owner 之一。')
  }
  const nextStatus = hasStatus ? assertStatus(input.status) : undefined
  const noteText = hasNote ? clip(String(input.note ?? ''), 2000).trim() : undefined
  if (hasNote && noteText === '') throw new FactoryToolError('code-factory: note 不能为空白。')
  const noteId = randomUUID()

  const { value } = await mutateFactory(call, factoryId, async (current) => {
    const task = (current.tasks ?? []).find((item) => item.id === taskId)
    if (task === undefined) throw new FactoryToolError(`code-factory: 工厂 ${factoryId} 没有任务 ${taskId}。`)
    const allowed = resolved.isCaptain || resolved.actor === task.owner || resolved.actor === task.createdBy
    if (!allowed) throw new FactoryToolError(`code-factory: 只有任务负责人 ${task.owner}、创建者 ${task.createdBy} 或队长可以更新任务 ${taskId}。`)
    const timestamp = call.store.now()
    if (hasOwner) {
      if (!resolved.isCaptain && resolved.actor !== task.createdBy) {
        throw new FactoryToolError('code-factory: 只有队长或任务创建者可以改 owner。')
      }
      const nextOwner = assertOwner(current, String(input.owner ?? ''))
      task.owner = nextOwner
    }
    if (nextStatus !== undefined && nextStatus !== task.status) {
      if (!TASK_TRANSITIONS[task.status].includes(nextStatus)) {
        throw new FactoryToolError(`code-factory: 任务 ${taskId} 不能从 ${task.status} 变为 ${nextStatus}。`)
      }
      // Task-board status is independent of the factory/member state machine;
      // it is validated by TASK_TRANSITIONS above and persisted with the task.
      Object.assign(task, { status: nextStatus })
    }
    if (hasProgress) task.progress = clip(String(input.progress ?? ''), 2000).trim()
    if (hasResult) task.result = clip(String(input.result ?? ''), 2000).trim()
    if (hasNote && noteText !== undefined) {
      if (!Array.isArray(task.notes)) Object.assign(task, { notes: [] })
      task.notes.push({ id: noteId, at: timestamp, by: resolved.actor, text: noteText })
    }
    task.updatedAt = timestamp
    return { task, noteTarget: hasNote ? task.owner : undefined }
  })

  let messageId: string | undefined
  let delivered = false
  let deliveryError: string | undefined
  if (value.noteTarget !== undefined && value.noteTarget !== resolved.actor) {
    const mail = `【任务备注 · ${value.task.id}】${roleTitle(resolved.actor)} 在任务「${value.task.title}」上留言:\n${noteText ?? ''}`
    messageId = randomUUID()
    try {
      await postMail(call, factoryId, { id: messageId, from: resolved.actor, to: value.noteTarget, content: mail, kind: 'handoff', ...(value.task.stage === undefined ? {} : { stage: value.task.stage }) })
    } catch (error) {
      deliveryError = `写入邮箱失败: ${error instanceof Error ? error.message : String(error)}`
    }
    const targetMember = (await call.store.load(factoryId))?.members.find((member) => member.role === value.noteTarget)
    if (deliveryError === undefined && targetMember?.sessionId) {
      const send = await sendToMember(call.plugin, call.caller, targetMember, mail, call.signal, { mode: 'queue', ...(value.task.stage === undefined ? {} : { stage: value.task.stage }) })
      delivered = send.ok
      if (!send.ok) deliveryError = send.error
    }
  }
  return {
    summary: `已更新任务 ${value.task.id}「${value.task.title}」：状态 ${value.task.status}，owner=${value.task.owner}${messageId === undefined ? '' : '；备注已通知负责人'}。`,
    factoryId,
    action,
    task: taskRows({ ...resolved.state, tasks: [value.task] })[0],
    ...(messageId === undefined ? {} : { messageId }),
    ...(messageId === undefined ? {} : { delivered }),
    ...(deliveryError === undefined ? {} : { deliveryError }),
    nextAction: `继续推进任务 ${value.task.id}；完成时 status="done" 并填写 result。`,
  }
}
