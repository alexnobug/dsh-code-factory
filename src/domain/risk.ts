/**
 * risk.ts — factory-side risk policy for approval-gated operations.
 *
 * Ordinary workspace reads/writes are low risk. Deleting/archiving a factory,
 * delivering/publishing, harvesting into the cross-project reuse library and
 * applying external reuse assets require a one-shot user approval. Out-of-bounds
 * access and explicit secret access are hard-denied: they never ask an answerer.
 *
 * The engine resolves the DSH `ctx.approval` service dynamically; a missing or
 * unavailable answerer fails closed. This module is pure and has no I/O.
 *
 * @module dsh-code-factory/domain/risk
 */

export type RiskLevel = 'low' | 'medium' | 'high' | 'critical'
export type RiskCode =
  | 'workspace-read-write'
  | 'delete'
  | 'out-of-bounds'
  | 'external-send'
  | 'external-read'
  | 'publish'
  | 'secret-access'

export type RiskOperation =
  | 'workspace_read_write'
  | 'delete'
  | 'out_of_bounds'
  | 'external_send'
  | 'publish'
  | 'secret_access'
  | 'factory_delete_archive'
  | 'factory_delete_destroy'
  | 'factory_reuse_harvest'
  | 'factory_reuse_apply'
  | 'factory_deliver'

export interface RiskAssessment {
  readonly operation: RiskOperation
  readonly level: RiskLevel
  readonly code: RiskCode
  readonly requiresApproval: boolean
  /** Hard deny: no approval prompt is allowed to override this. */
  readonly deny: boolean
  readonly summary: string
}

const ASSESSMENTS: Readonly<Record<RiskOperation, Omit<RiskAssessment, 'operation'>>> = {
  workspace_read_write: { level: 'low', code: 'workspace-read-write', requiresApproval: false, deny: false, summary: '工作区内普通读写自动放行' },
  delete: { level: 'high', code: 'delete', requiresApproval: true, deny: false, summary: '删除/归档需要一次性人工批准' },
  out_of_bounds: { level: 'critical', code: 'out-of-bounds', requiresApproval: false, deny: true, summary: '越界访问直接硬拒绝' },
  external_send: { level: 'high', code: 'external-send', requiresApproval: true, deny: false, summary: '外发/跨项目写入需要一次性人工批准' },
  publish: { level: 'high', code: 'publish', requiresApproval: true, deny: false, summary: '发布/交付需要一次性人工批准' },
  secret_access: { level: 'high', code: 'secret-access', requiresApproval: true, deny: false, summary: '密钥访问需要一次性人工批准' },
  factory_delete_archive: { level: 'high', code: 'delete', requiresApproval: true, deny: false, summary: '归档工厂会中断成员并移出活动索引，需要一次性批准' },
  factory_delete_destroy: { level: 'high', code: 'delete', requiresApproval: true, deny: false, summary: '永久删除工厂不可恢复，需要一次性批准' },
  factory_reuse_harvest: { level: 'high', code: 'external-send', requiresApproval: true, deny: false, summary: '把工件沉淀到跨项目复用库属于外发，需要一次性批准' },
  factory_reuse_apply: { level: 'medium', code: 'external-read', requiresApproval: true, deny: false, summary: '把跨项目复用资产复制进工作区需要一次性批准' },
  factory_deliver: { level: 'high', code: 'publish', requiresApproval: true, deny: false, summary: '标记交付属于发布动作，需要一次性批准' },
}

/** Assess one operation; unknown operations fail closed as high-risk approval. */
export function assessRisk(operation: RiskOperation): RiskAssessment {
  const found = ASSESSMENTS[operation]
  if (found === undefined) {
    return {
      operation,
      level: 'high',
      code: 'external-send',
      requiresApproval: true,
      deny: false,
      summary: `未识别操作 ${String(operation)}，按高风险审批处理`,
    }
  }
  return { operation, ...found }
}
