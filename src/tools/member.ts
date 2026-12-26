/**
 * member.ts — the **6 member tools** (`factory_report` / `factory_inbox` /
 * `factory_block` / `factory_ask` / `factory_answer` / `factory_task`), as `defineTool` definitions.
 *
 * These are the member-facing factory tools. On DSH 0.3 the captain tools are
 * hidden from delegated agents by per-Agent `AgentToolRegistry.set(...)` sets
 * (`tools/captain.ts`), while the spawn preflight refuses to create a member
 * before all three of these exist. That is the tool half of the depth-0
 * rule — a member works, reports and escalates, and never adjudicates. The
 * historical `toolFilter` list is still computed as an audit/preflight guard for
 * older hosts, but it is not sent on the 0.2.2 flat start spec.
 *
 * Identity is derived, never claimed: a member tool finds the factory by looking
 * for the calling session id in `members[].sessionId`, so a captain session that
 * calls `factory_report` gets a refusal telling it to use `factory_status`
 * instead of silently writing into someone else's roster row.
 *
 * @module dsh-code-factory/tools/member
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ParameterPropertySpec, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'

import { MEMBER_BASE_TOOL_NAMES } from '../runtime/tool-surface.js'
import { answerMember, askMember, blockFromMember, manageTasks, readMemberInbox, reportFromMember } from './engine.js'
import { renderToolResult, resolveToolCall, type FactoryToolConfig } from './context.js'

/* ---------------------------------------------------------------- fragments */

/**
 * The three member tools, in registration order — an alias of
 * {@link MEMBER_BASE_TOOL_NAMES} in `runtime/tool-surface.ts`, which is the
 * **single source of truth** for the member tool set (review finding M14).
 *
 * The same array is what the spawn preflight validates against the live
 * registry, so this name must stay an alias and never be re-forked into a
 * literal: a name listed here but not registered makes every member spawn fail
 * its preflight, and a name registered but missing from the list stays reachable
 * for members.
 */
export const MEMBER_TOOL_NAMES: readonly string[] = MEMBER_BASE_TOOL_NAMES

/** Shared parameter: an explicit factory id (the member may belong to exactly one). */
const FACTORY_ID = {
  type: 'string',
  description: '工厂 id；成员通常只需要所属的那一个，省略时会自动解析（members[].sessionId === 本会话）。',
} as const satisfies ParameterPropertySpec

/** One inbox row. */
const INBOX_ROWS = {
  type: 'array',
  items: {
    type: 'object',
    additionalProperties: false,
    properties: {
      id: { type: 'string', required: true },
      from: { type: 'string', required: true },
      content: { type: 'string', required: true },
      ts: { type: 'number', required: true },
      status: { type: 'string', required: true },
      kind: { type: 'string' },
      stage: { type: 'string' },
    },
  },
} as const satisfies ValueSchemaSpec

/** One task row / note row for factory_task output. */
const TASK_NOTE_ROWS = {
  type: 'array',
  items: {
    type: 'object',
    additionalProperties: false,
    properties: {
      id: { type: 'string', required: true },
      at: { type: 'number', required: true },
      by: { type: 'string', required: true },
      text: { type: 'string', required: true },
    },
  },
} as const satisfies ValueSchemaSpec
const TASK_ROW = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    title: { type: 'string', required: true },
    stage: { type: 'string' },
    owner: { type: 'string', required: true },
    status: { type: 'string', required: true },
    progress: { type: 'string' },
    result: { type: 'string' },
    createdBy: { type: 'string', required: true },
    createdAt: { type: 'number', required: true },
    updatedAt: { type: 'number', required: true },
    notes: { ...TASK_NOTE_ROWS, required: true },
  },
} as const satisfies ValueSchemaSpec
const TASK_ROWS = {
  type: 'array',
  items: TASK_ROW,
} as const satisfies ValueSchemaSpec

/* ------------------------------------------------------------ registration */

/**
 * Registers the 6 member tools into the shared registry.
 *
 * Called before the captain tools (`tools/index.ts`): the spawn preflight in
 * `runtime/tool-surface` checks these names against the live registry, so they
 * must be registered in the same activation that will spawn members.
 *
 * @param ctx - host context with the `tools` service injected.
 * @param config - resolved plugin configuration.
 */
export function registerFactoryMemberTools(ctx: Context, config: FactoryToolConfig): void {
  const effect = (name: string, dispose: () => void): void => {
    ctx.effect(() => dispose, `code-factory: tool ${name}`)
  }

  /* -------------------------------------------------------- factory_report */

  effect(
    'factory_report',
    ctx.tools.register(
      defineTool({
        name: 'factory_report',
        description:
          '成员向队长回报：把「这一阶段做到哪一步」写进工厂记录（成员状态 + 邮箱 + 工件登记）。'
          + '何时用：完成本阶段工件后（status=done）、需要说明进展时（working）、或无法继续时（blocked，或用 factory_block 详细说明）。'
          + '状态=done 后请停下等队长裁决门禁——**不要**自行宣布通过、也不要自行进入下一阶段。'
          + 'artifacts 里的路径必须是工作区相对路径，会被登记成阶段交接工件；宿主会立即计算并记录 sha256，'
          + '门禁裁决时若文件在回报后被改动或缺失，会按证据失效打回，必须重新生成并再次回报。'
          + '可选 requestId 用于重试幂等：相同 requestId 的重复回报会返回原消息且不改状态。',
        parameters: {
          status: {
            type: 'string',
            required: true,
            enum: ['working', 'done', 'blocked', 'note'],
            description: 'working=还在做；done=本阶段工件已完成，请队长裁决门禁；blocked=卡住；note=只留一条记录、不改状态。',
          },
          summary: { type: 'string', required: true, description: '一句话结论：做到了什么 / 卡在哪里（不要贴长日志）。' },
          factoryId: FACTORY_ID,
          stage: { type: 'string', description: '本次回报所属阶段 id；省略时用你当前所在阶段。' },
          artifacts: {
            type: 'array',
            items: { type: 'string' },
            description: '本次产出/改动的工件路径（工作区相对 POSIX，如 PRD.md、src/app.py）。',
          },
          commands: { type: 'array', items: { type: 'string' }, description: '你真实执行过的命令（会原样记录，供队长与门禁复核）。' },
          next: { type: 'string', description: '你需要队长/用户提供什么才能继续（可选）。' },
          requestId: {
            type: 'string',
            description: '可选幂等键：同一成员/阶段重复提交同一个 requestId 时，直接返回原回报消息，不重复登记/发邮件。',
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              summary: { type: 'string', required: true },
              factoryId: { type: 'string', required: true },
              role: { type: 'string', required: true },
              status: { type: 'string', required: true },
              stage: { type: 'string', required: true },
              settledAttempts: { type: 'number', required: true },
              artifactsRegistered: { type: 'array', required: true, items: { type: 'string' } },
              artifactRejected: { type: 'array', required: true, items: { type: 'string' } },
              evidence: {
                type: 'array',
                required: true,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    path: { type: 'string', required: true },
                    bytes: { type: 'number', required: true },
                    sha256: { type: 'string' },
                    at: { type: 'number', required: true },
                  },
                },
              },
              messageId: { type: 'string', required: true },
              captainNotified: { type: 'boolean', required: true },
              duplicate: { type: 'boolean' },
              nextAction: { type: 'string', required: true },
            },
          },
          render: (_args, value) => renderToolResult(String(value.summary), value),
        },
        async execute(args, exec) {
          const call = resolveToolCall(exec, config)
          return await reportFromMember(call, args)
        },
      }),
    ),
  )

  /* --------------------------------------------------------- factory_inbox */

  effect(
    'factory_inbox',
    ctx.tools.register(
      defineTool({
        name: 'factory_inbox',
        description:
          '读你自己的邮箱（队长发来的派发单 / 打回单 / 指令），默认只取未读并把它们标记为已读。'
          + '何时用：收到唤醒后先看一眼有没有新指令；或不确定下一步做什么时。'
          + '想重看历史用 includeRead=true 且 markRead=false，避免把没处理的消息标记掉。',
        parameters: {
          factoryId: FACTORY_ID,
          limit: { type: 'number', description: '最多返回多少条（默认 20，最新的在后）。' },
          includeRead: { type: 'boolean', description: 'true 时连已读消息一起返回（默认只看未读）。' },
          markRead: { type: 'boolean', description: '设为 false 时只读不标记已读（默认读取后标记为已读）。' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              summary: { type: 'string', required: true },
              factoryId: { type: 'string', required: true },
              role: { type: 'string', required: true },
              messages: { ...INBOX_ROWS, required: true },
              markedRead: { type: 'number', required: true },
              remainingUnread: { type: 'number', required: true },
              nextAction: { type: 'string', required: true },
            },
          },
          render: (_args, value) => renderToolResult(String(value.summary), value),
        },
        async execute(args, exec) {
          const call = resolveToolCall(exec, config)
          return await readMemberInbox(call, args)
        },
      }),
    ),
  )

  /* --------------------------------------------------------- factory_block */

  effect(
    'factory_block',
    ctx.tools.register(
      defineTool({
        name: 'factory_block',
        description:
          '上报 BLOCKED：把「被什么挡住、需要什么」写进工厂记录并升级给队长（同时把你标记为 blocked，调度器不会再给你派活）。'
          + '何时用：缺少必要输入 / 契约矛盾 / 权限或环境不可用，且你无法在不越界的前提下继续时。'
          + '上报后停下等指令；不要绕过门禁、不要扩大工件边界、不要伪造证据。',
        parameters: {
          reason: { type: 'string', required: true, description: '卡住的具体原因（缺什么、谁挡住了、复现方式）。' },
          need: { type: 'string', description: '你需要队长/用户提供什么才能继续（越具体越好）。' },
          factoryId: FACTORY_ID,
          stage: { type: 'string', description: '出问题的阶段 id；省略时用你当前所在阶段。' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              summary: { type: 'string', required: true },
              factoryId: { type: 'string', required: true },
              role: { type: 'string', required: true },
              stage: { type: 'string', required: true },
              blocked: { type: 'boolean', required: true },
              messageId: { type: 'string', required: true },
              need: { type: 'string' },
              nextAction: { type: 'string', required: true },
            },
          },
          render: (_args, value) => renderToolResult(String(value.summary), value),
        },
        async execute(args, exec) {
          const call = resolveToolCall(exec, config)
          return await blockFromMember(call, args)
        },
      }),
    ),
  )

  /* ----------------------------------------------------------- factory_ask */

  effect(
    'factory_ask',
    ctx.tools.register(
      defineTool({
        name: 'factory_ask',
        description:
          '成员向另一名已激活成员提出**受控的、持久化的问题**（不是自由群聊）：写入 factory.json.qa 与对方邮箱，'
          + '带 TTL（默认 15 分钟）、防等待环、最多 20 条未关闭；同一 requestId 重试返回原问题。'
          + '被提问者用 factory_answer(questionId, answer=...) 回答，或任一方 cancel=true 取消。'
          + '何时用：reviewer 向 implementer 追问接口/边界/验收细节，且不应打断阶段推进；不要用本工具聊无关话题。',
        parameters: {
          factoryId: FACTORY_ID,
          to: { type: 'string', required: true, description: '被提问的成员角色 id（必须是本工厂已激活成员，不能是自己）。' },
          question: { type: 'string', required: true, description: '要问的具体问题（会被落盘并投递到对方收件箱）。' },
          stage: { type: 'string', description: '关联阶段 id；省略时用你当前阶段。' },
          ttlMinutes: { type: 'number', description: '有效期（分钟，1–1440，默认 15）；过期后不能再回答。' },
          requestId: { type: 'string', description: '可选幂等键：同一成员重复提问同一个 requestId 时返回原问题。' },
          deliver: { type: 'boolean', description: '默认 true；false 时只写邮箱、不唤醒对方。' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              summary: { type: 'string', required: true },
              factoryId: { type: 'string', required: true },
              questionId: { type: 'string', required: true },
              from: { type: 'string', required: true },
              to: { type: 'string', required: true },
              stage: { type: 'string' },
              status: { type: 'string', required: true },
              createdAt: { type: 'number', required: true },
              expiresAt: { type: 'number', required: true },
              delivered: { type: 'boolean', required: true },
              deliveryError: { type: 'string' },
              messageId: { type: 'string', required: true },
              duplicate: { type: 'boolean' },
              nextAction: { type: 'string', required: true },
            },
          },
          render: (_args, value) => renderToolResult(String(value.summary), value),
        },
        async execute(args, exec) {
          const call = resolveToolCall(exec, config)
          return await askMember(call, args)
        },
      }),
    ),
  )

  /* -------------------------------------------------------- factory_answer */

  effect(
    'factory_answer',
    ctx.tools.register(
      defineTool({
        name: 'factory_answer',
        description:
          '回答（或取消）factory_ask 创建的问题：只有被提问者能回答；提问者/被提问者可 cancel=true 取消；'
          + '已回答/已取消/已过期的问题拒绝再次处理；同一 requestId 重试返回原结果。回答会写回提问者邮箱并投递。'
          + '何时用：你收到【成员提问】或 factory_status.qa 中有待回答的问题时。',
        parameters: {
          factoryId: FACTORY_ID,
          questionId: { type: 'string', required: true, description: 'factory_ask 返回的提问 id。' },
          answer: { type: 'string', description: '回答内容（cancel=false/缺省时必填）。' },
          cancel: { type: 'boolean', description: 'true 表示取消这次提问（提问者或被提问者都可取消）。' },
          requestId: { type: 'string', description: '可选幂等键：同一成员重复回答同一个 requestId 时返回原结果。' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              summary: { type: 'string', required: true },
              factoryId: { type: 'string', required: true },
              questionId: { type: 'string', required: true },
              from: { type: 'string', required: true },
              to: { type: 'string', required: true },
              status: { type: 'string', required: true },
              answeredBy: { type: 'string', required: true },
              delivered: { type: 'boolean', required: true },
              deliveryError: { type: 'string' },
              messageId: { type: 'string' },
              duplicate: { type: 'boolean' },
              nextAction: { type: 'string', required: true },
            },
          },
          render: (_args, value) => renderToolResult(String(value.summary), value),
        },
        async execute(args, exec) {
          const call = resolveToolCall(exec, config)
          return await answerMember(call, args)
        },
      }),
    ),
  )

  /* ---------------------------------------------------------- factory_task */

  effect(
    'factory_task',
    ctx.tools.register(
      defineTool({
        name: 'factory_task',
        description:
          '显式任务板 / 阶段内待办（成员与队长都可调用）：create / update / list。'
          + '任务是持久化对象（owner、状态 active/review/blocked/done/cancelled、progress、result、notes），'
          + '不靠解析聊天；别人加的 note 会写入 owner 邮箱并投递。成员可更新自己负责或创建的任务，队长可管理全部。',
        parameters: {
          factoryId: FACTORY_ID,
          action: { type: 'string', required: true, enum: ['create', 'update', 'list'], description: 'create 建任务；update 改状态/进展/结果/owner/备注；list 看任务板。' },
          taskId: { type: 'string', description: 'update 必填：任务 id。' },
          title: { type: 'string', description: 'create 必填：任务标题。' },
          owner: { type: 'string', description: '负责人角色 id；成员省略时为自己，队长创建时必须指定。' },
          stage: { type: 'string', description: '关联阶段 id；create 省略时用当前阶段。list 时可作过滤。' },
          status: { type: 'string', description: '任务状态 active / review / blocked / done / cancelled；list 时可作过滤。' },
          progress: { type: 'string', description: '进展摘要（可更新）。' },
          result: { type: 'string', description: '完成结果（可更新）。' },
          note: { type: 'string', description: '追加备注；非 owner 留言会写入并投递到 owner 邮箱。' },
          requestId: { type: 'string', description: 'create 可选幂等键：同一创建者重复 requestId 返回原任务。' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              summary: { type: 'string', required: true },
              factoryId: { type: 'string', required: true },
              action: { type: 'string', required: true },
              task: TASK_ROW,
              tasks: TASK_ROWS,
              counts: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  total: { type: 'number', required: true },
                  active: { type: 'number', required: true },
                  review: { type: 'number', required: true },
                  blocked: { type: 'number', required: true },
                  done: { type: 'number', required: true },
                  cancelled: { type: 'number', required: true },
                },
              },
              messageId: { type: 'string' },
              delivered: { type: 'boolean' },
              deliveryError: { type: 'string' },
              duplicate: { type: 'boolean' },
              nextAction: { type: 'string', required: true },
            },
          },
          render: (_args, value) => renderToolResult(String(value.summary), value),
        },
        async execute(args, exec) {
          const call = resolveToolCall(exec, config)
          return await manageTasks(call, args)
        },
      }),
    ),
  )
}
