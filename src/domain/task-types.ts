/**
 * task-types.ts — the five routable task families.
 *
 * Port of the prototype's 任务类型 → 编制映射 (Kimi 骨架 `TASK_TYPES`, extended
 * to the five families this project promises): `web_fullstack`, `api_only`,
 * `data_pipeline`, `script_tool`, `ml_model`.
 *
 * `team` is the **default** roster in suggested join order. It is a starting
 * point, not a promise: `router.assembleTeam` adds the mandatory iron triangle
 * and the security specialist, then enforces the roster cap.
 *
 * PURITY CONTRACT (hard): no external imports, no Node API, no side effects.
 *
 * @module dsh-code-factory/domain/task-types
 */

import type { TaskTypeDef } from '../shared/types.js'
import { PIPELINE_IDS } from './pipeline.js'
import { isRoleId } from './roles.js'

/** The five families, most expensive pipeline first (the last entry is the fallback). */
export const TASK_TYPES: readonly TaskTypeDef[] = [
  {
    id: 'web_fullstack',
    label: 'Web 全栈应用',
    keywords: [
      '网站',
      '网页',
      'web',
      '前端',
      '页面',
      '小程序',
      '后台管理',
      '管理后台',
      '全栈',
      'fullstack',
      '电商',
      '商城',
      'dashboard',
      '控制台',
    ],
    team: ['pm', 'ui_designer', 'sys_arch', 'db_arch', 'api_designer', 'security_eng', 'fe_dev', 'be_dev', 'reviewer', 'qa', 'devops'],
    pipeline: 'fullstack',
  },
  {
    id: 'api_only',
    label: '后端 API 服务',
    keywords: ['api', '接口', '后端服务', '微服务', 'restful', '服务端', '后端', 'endpoint', 'sdk'],
    team: ['pm', 'sys_arch', 'api_designer', 'db_arch', 'security_eng', 'be_dev', 'reviewer', 'qa', 'devops'],
    pipeline: 'api',
  },
  {
    id: 'data_pipeline',
    label: '数据管道',
    keywords: [
      '爬虫',
      'etl',
      '数据清洗',
      '数据采集',
      '数据处理',
      '数据管道',
      '数据同步',
      '数据仓库',
      '报表',
      '数据源',
      '批量导入',
    ],
    team: ['pm', 'sys_arch', 'db_arch', 'be_dev', 'reviewer', 'qa', 'devops'],
    pipeline: 'data',
  },
  {
    id: 'ml_model',
    label: '机器学习模型',
    keywords: [
      '模型',
      '训练',
      '机器学习',
      '深度学习',
      '神经网络',
      '推荐算法',
      '预测',
      '微调',
      'llm',
      '推理服务',
      'embedding',
      'rag',
      '特征工程',
    ],
    team: ['pm', 'sys_arch', 'be_dev', 'reviewer', 'qa', 'devops'],
    pipeline: 'ml',
  },
  {
    id: 'script_tool',
    label: '脚本 / 工具',
    keywords: ['脚本', '小工具', '工具', '自动化', 'cli', '命令行', '批处理', '定时任务', 'rename', '转换器'],
    team: ['pm', 'be_dev', 'reviewer', 'qa', 'devops'],
    pipeline: 'lightweight',
  },
]

/**
 * Fallback family when no keyword matches: the cheapest pipeline. The router
 * guarantees this id is the **last** entry of {@link TASK_TYPES}, so "no match"
 * and "weakest match" resolve the same way.
 */
export const DEFAULT_TASK_TYPE_ID = 'script_tool'

/** All family ids, in registry order. */
export const TASK_TYPE_IDS: readonly string[] = TASK_TYPES.map((def) => def.id)

/** Every family id the project promises to route (schema for the self-check). */
export const REQUIRED_TASK_TYPE_IDS: readonly string[] = [
  'web_fullstack',
  'api_only',
  'data_pipeline',
  'script_tool',
  'ml_model',
]

/** One family by id. */
export function getTaskType(id: string): TaskTypeDef | undefined {
  const key = id.trim().toLowerCase()
  return TASK_TYPES.find((def) => def.id === key)
}

/**
 * How many members one family's roster needs: its declared `team` plus the
 * corners the router guarantees (two of which every roster already lists, so
 * this is `team.length` today — the computation keeps it honest if a roster ever
 * forgets one). This is the number a roster cap must never fall below, which is
 * why {@link import('./router.js').DEFAULT_MAX_MEMBERS} is derived from it.
 */
export function requiredTeamSize(task: TaskTypeDef | undefined): number {
  if (task === undefined) return 0
  return new Set([...task.team, 'pm', 'qa']).size
}

/** The widest family roster — the smallest cap that trims nothing, ever. */
export function widestTeamSize(): number {
  return TASK_TYPES.reduce((widest, def) => Math.max(widest, requiredTeamSize(def)), 0)
}

/** True when `id` names a registered family. */
export function isTaskTypeId(id: string): boolean {
  return getTaskType(id) !== undefined
}

/** The fallback family (never `undefined` — the registry always has entries). */
export function defaultTaskType(): TaskTypeDef {
  return getTaskType(DEFAULT_TASK_TYPE_ID) ?? TASK_TYPES[TASK_TYPES.length - 1]!
}

/** Result of auditing the task-type registry. */
export interface TaskTypeValidation {
  readonly ok: boolean
  readonly errors: readonly string[]
}

/** Parameter audit for the registry — run by the offline self-check. */
export function validateTaskTypes(): TaskTypeValidation {
  const errors: string[] = []
  const ids = new Set<string>()
  for (const def of TASK_TYPES) {
    const at = (message: string): void => {
      errors.push(`任务类型 ${def.id}: ${message}`)
    }
    if (ids.has(def.id)) at('id 重复')
    ids.add(def.id)
    if (!def.label || def.label.trim().length === 0) at('label 为空')
    if (def.keywords.length === 0) at('关键词表为空')
    if (def.keywords.some((word) => word.trim().length === 0)) at('关键词表含空字符串')
    if (def.team.length === 0) at('默认编制为空')
    if (new Set(def.team).size !== def.team.length) at('默认编制含重复角色')
    for (const role of def.team) {
      if (!isRoleId(role)) at(`默认编制引用了未注册角色 ${role}`)
    }
    if (!PIPELINE_IDS.includes(def.pipeline)) at(`引用了未知流水线 ${def.pipeline}`)
  }
  for (const required of REQUIRED_TASK_TYPE_IDS) {
    if (!ids.has(required)) errors.push(`缺少必备任务类型 ${required}`)
  }
  if (!ids.has(DEFAULT_TASK_TYPE_ID)) {
    errors.push(`默认任务类型 ${DEFAULT_TASK_TYPE_ID} 未注册`)
  }
  const last = TASK_TYPES[TASK_TYPES.length - 1]
  if (last && last.id !== DEFAULT_TASK_TYPE_ID) {
    errors.push(`默认任务类型必须是注册表最后一项（当前最后一项是 ${last.id}）`)
  }
  for (const pipeline of PIPELINE_IDS) {
    if (!TASK_TYPES.some((def) => def.pipeline === pipeline)) {
      errors.push(`流水线 ${pipeline} 没有被任何任务类型使用`)
    }
  }
  return { ok: errors.length === 0, errors }
}
