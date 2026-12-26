/**
 * engine/approval.ts — DSH `ctx.approval` bridge for factory risk gates.
 *
 * High-risk operations create a one-shot approval request against the live
 * caller agent. Only `allowed-once` proceeds; rejection, cancellation, a
 * missing service or a throwing answerer all fail closed. Every decision is
 * appended to `factory.json.riskApprovals` (best effort) alongside DSH's own
 * `approval/asked` + `approval/decided` session audit.
 *
 * @module dsh-code-factory/tools/engine/approval
 */

import type { RiskApprovalRecord } from '../../shared/types.js'
import { assessRisk } from '../../domain/risk.js'
import type { RiskAssessment, RiskOperation } from '../../domain/risk.js'
import { FactoryToolError, logLine, mutateFactory } from '../context.js'
import type { ToolCallContext } from '../context.js'

export interface ApprovalRequestLike {
  readonly agent: unknown
  readonly toolName: string
  readonly reason: string
  readonly signal?: AbortSignal
}

export interface ApprovalServiceLike {
  readonly request?: (request: ApprovalRequestLike) => Promise<string>
}

export interface RiskApprovalInput {
  readonly operation: RiskOperation
  readonly toolName: string
  readonly factoryId?: string
  readonly target?: string
  readonly reason: string
}

export interface RiskApprovalDecision {
  readonly allowed: boolean
  readonly outcome: string
  readonly assessment: RiskAssessment
  readonly reason: string
}

async function audit(
  call: ToolCallContext,
  input: RiskApprovalInput,
  assessment: RiskAssessment,
  outcome: string,
  allowed: boolean,
  reason: string,
): Promise<void> {
  if (input.factoryId === undefined) return
  const record: RiskApprovalRecord = {
    at: call.store.now(),
    operation: assessment.operation,
    toolName: input.toolName,
    code: assessment.code,
    level: assessment.level,
    outcome,
    allowed,
    reason,
    actor: call.callerId,
    ...(input.target === undefined ? {} : { target: input.target }),
  }
  try {
    await mutateFactory(call, input.factoryId, async (current) => {
      Object.assign(current, { riskApprovals: [...(current.riskApprovals ?? []), record].slice(-100) })
    })
  } catch (error) {
    // DSH's session approval events remain the durable authoritative audit; a
    // factory mirror failure must not silently turn a denial into an allow.
    logLine(call.plugin, 'warn', `风险审批审计写入 factory.json 失败（不影响审批结论）: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Request approval for a risk-gated operation; throws before any mutation when not allowed. */
export async function requireRiskApproval(
  call: ToolCallContext,
  input: RiskApprovalInput,
): Promise<RiskApprovalDecision> {
  const assessment = assessRisk(input.operation)
  const reason = `[${assessment.code}/${assessment.level}] ${assessment.summary}: ${input.reason}`
  if (assessment.deny) {
    await audit(call, input, assessment, 'hard-denied', false, reason)
    throw new FactoryToolError(
      `code-factory: 高风险操作 ${input.toolName} 被硬拒绝（${assessment.code}/${assessment.level}）：${assessment.summary}。`
        + ` 说明: ${input.reason}`,
    )
  }
  if (!assessment.requiresApproval) {
    return { allowed: true, outcome: 'automatic', assessment, reason }
  }

  const service = (call.plugin as unknown as { readonly approval?: ApprovalServiceLike }).approval
  let outcome = 'unavailable'
  let detail = 'DSH approval 服务不可用（fail-closed）'
  if (service !== undefined && typeof service.request === 'function') {
    try {
      outcome = String(await service.request({
        agent: call.caller,
        toolName: input.toolName,
        reason,
        signal: call.signal,
      }))
      detail = `审批结果 ${outcome}`
    } catch (error) {
      outcome = 'unavailable'
      detail = `审批请求异常（fail-closed）: ${error instanceof Error ? error.message : String(error)}`
    }
  }
  const allowed = outcome === 'allowed-once'
  await audit(call, input, assessment, outcome, allowed, reason)
  if (!allowed) {
    throw new FactoryToolError(
      `code-factory: 高风险操作 ${input.toolName} 未获批准（${assessment.code}/${assessment.level}，${detail}）：${input.reason}。`
        + ' 这是 fail-closed：不要绕过审批或伪造证据。',
    )
  }
  return { allowed, outcome, assessment, reason }
}
