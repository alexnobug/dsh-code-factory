/**
 * `codeFactory` dictionary namespace for every plugin-owned Web surface.
 *
 * Locale contract (docs/API-CONTRACTS.md §2.6): the namespace table lives on
 * `@deepseek-ai/dsh-client-ui-slots` and is extended by declaration merging.
 * Declaring it here has two effects:
 *
 *   1. `ctx.locale.register('codeFactory', { zh, en })` becomes the *typed*
 *      overload — each dictionary is checked against the merged key union, so a
 *      missing or extra key is a compile error and the two languages can never
 *      drift apart.
 *   2. Every slot entry registered with `locale: CODE_FACTORY_LOCALE_NAMESPACE`
 *      receives the framework-synthesized `t` seat, typed to exactly this key
 *      union (plus the shared `common` vocabulary).
 *
 * Chinese is the source of truth for the key set; `en` is constrained by
 * `Record<CodeFactoryLocaleKey, string>` so it must cover it exactly.
 *
 * @module dsh-code-factory/client/locales
 */

import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'

/** Dictionary namespace owned by the code-factory client plugin. */
export const CODE_FACTORY_LOCALE_NAMESPACE = 'codeFactory'

/** Simplified Chinese dictionary — the key-set source of truth. */
export const zh = {
  /* ------------------------------------------------------------- identity */
  'app.brand': 'CODE FACTORY',
  'app.brandSub': '多AGENT开发团队指挥中心',
  'app.title': '工厂驾驶舱',

  /* --------------------------------------------------------------- header */
  'header.factory': '工厂',
  'header.factoryNone': '暂无工厂',
  'header.pickFactory': '选择工厂',
  'header.pickFactoryHint': '本会话的工厂（可选看全部工作区）',
  'header.mission': 'MISSION',
  'header.taskType': '任务类型',
  'header.pipeline': '流水线',
  'header.security': '安全触发',
  'header.securityOn': '已触发',
  'header.tokens': 'TOKENS',
  'header.artifacts': '工件',
  'header.dod': 'DoD',
  'header.elapsed': '已用时',
  'header.clock': '时钟',
  'header.progress': '总进度',
  'header.refresh': '立即刷新',
  'header.updatedAt': '更新于 {time}',

  'header.phase.staged': '待审批',
  'header.phase.running': '运行中',
  'header.phase.halted': '已暂停',
  'header.phase.delivered': '已交付',
  'header.phase.discarded': '已废弃',

  'header.link.idle': '未连接',
  'header.link.connecting': '连接中',
  'header.link.live': '实时',
  'header.link.stale': '宿主重启中',
  'header.link.error': '连接失败',

  'header.scope.session': '本会话',
  'header.scope.picked': '手动选定',
  'header.scope.index': '全部工作区索引',
  'header.scope.hint': '面板当前请求的是：本会话的工厂（?sessionId=）／你手动选定的工厂（?id=）／跨工作区索引（索引只用于下拉列表，不会当快照显示）',

  /* --------------------------------------------------------------- alerts */
  'alert.badge': '⚠ {count}',
  'alert.badgeTitle': '最要紧的一条：{title} → {next}',
  'alert.aria': '需要人工处理的事项',
  'alert.more': '还有 {count} 条',

  /* --------------------------------------------------------------- roster */
  'roster.title': '团队编制 ROSTER',
  'roster.active': '{active}/{total} 活跃',
  'roster.empty': '暂无成员编制',
  'roster.tokens': 'tokens',
  'roster.stage': '阶段',
  'roster.stageNone': '未分配阶段',
  'roster.model': '模型',
  'roster.legend.reasoner': '编码/审查岗',
  'roster.legend.chat': '非编码岗',
  'roster.tier.reasoner': 'reasoner',
  'roster.tier.chat': 'chat',

  'member.status.staged': '已入编',
  'member.status.idle': '待命',
  'member.status.working': '工作中',
  'member.status.rework': '返修中',
  'member.status.blocked': '已打回',
  'member.status.done': '已完成',
  'member.status.error': '启动失败',
  'member.status.removed': '已移除',

  /* --------------------------------------------------------------- roles */
  'role.captain': '队长',

  /* ---------------------------------------------------------- work output */
  'work.title': 'WORK OUTPUT · workspace/ 真实产出',
  'work.duties': '职责',
  'work.route': '路由',
  'work.session': '会话',
  'work.spawnError': '启动失败',
  'work.messages': '协作消息 {count}',
  'work.none': '从左侧编制中选择一个角色',
  'work.empty.title': '该 Agent 尚未被调度',
  'work.empty.body': '等待流程引擎到达其负责阶段',
  'work.streamEmpty': '该角色暂无协作消息',
  'work.round': 'R{round}',

  /* ------------------------------------------------------------- pipeline */
  'pipeline.title': '流程流水线 PIPELINE',
  'pipeline.subtitle': '门禁强制 · 阶段顺序不可跳',
  'pipeline.empty': '暂无流水线',
  'pipeline.roles': '{count} 角色',
  'pipeline.legend.parallel': '并行阶段',
  'pipeline.legend.approval': '人工审批门禁',
  'pipeline.legend.rework': '打回循环 (R=轮次)',

  'stage.status.pending': '待办',
  'stage.status.active': '进行中',
  'stage.status.gate': '门禁中',
  'stage.status.passed': '已通过',
  'stage.status.rejected': '被打回',

  'pipeline.gate.checklist': '清单门禁',
  'pipeline.gate.keyword': '关键词门禁',
  'pipeline.gate.script': '脚本门禁',
  'pipeline.gate.composite': '复合门禁',
  'pipeline.gate.dod': 'DoD 门禁',
  'pipeline.gate.unknown': '门禁未知',
  'pipeline.gate.unknownHint': '该阶段的门禁类型无法解析：流水线模板已缺失，也没有最后一次门禁记录',

  /* ---------------------------------------------------------------- tabs */
  // The right column no longer switches tabs; these two keys stay so a stale
  // registration or an outside consumer keeps compiling. The panel itself uses
  // the always-on `section.*` titles below.
  'tabs.feed': '实时动态',
  'tabs.artifacts': '工件 {count}',
  'tabs.dod': 'DoD 验收',

  /* ------------------------------------------------- right column sections */
  'section.feed': '实时动态',
  'section.feedNote': '{count} 条',
  'section.artifacts': '工件',
  'section.artifactsNote': '{count} 件',
  'section.dod': 'DoD 验收',
  'section.dodNote': '{passed}/{total} 通过',
  'section.evolution': '进化 · 跨任务教训',
  'section.evolutionNote': '{count} 条',

  /* ---------------------------------------------------------------- feed */
  'feed.empty.title': '等待第一条工厂事件',
  'feed.empty.body': 'factory_plan 建立工厂后，协作事件会实时出现在这里',
  'feed.round': 'R{round}',
  'feed.stage': '阶段 {stage}',
  'feed.endpoint.unparsed': '无法解析',
  'feed.endpoint.unparsedHint': '这条记录的来源/收件人无法解析，工厂记录里没有这一方（不做替换，按原样显示）',

  'feed.kind.system': '系统',
  'feed.kind.dispatch': '派发',
  'feed.kind.reject': '打回',
  'feed.kind.handoff': '交接',
  'feed.kind.report': '汇报',
  'feed.kind.blocked': '阻塞',
  'feed.kind.approval': '审批',

  /* ----------------------------------------------------------- artifacts */
  'artifacts.title': 'ARTIFACTS · 工件登记表',
  'artifacts.empty': 'workspace/ 暂无产出',
  'artifacts.by': 'by {role}',
  'artifacts.stage': '阶段 {stage}',

  /* ----------------------------------------------------------------- dod */
  'dod.title': 'DEFINITION OF DONE · 机器校验 · 缺一不予交付',
  'dod.empty': '尚未生成 DoD 清单',
  'dod.passed': '通过 {passed}/{total}',
  'dod.itemOk': '通过',
  'dod.itemFail': '未通过',
  'dod.itemSkip': '未触发',
  'dod.evidence': '证据',

  /* ----------------------------------------------------------- evolution */
  'evolution.stat.total': '总教训 {count}',
  'evolution.stat.recurring': '反复出现 {count}',
  'evolution.stat.resolved': '已解决 {count}',
  'evolution.count': '×{count}',
  'evolution.countHint': '同一教训已出现 {count} 次',
  'evolution.resolved': '已解决',
  'evolution.empty': '还没有教训记录',
  'evolution.emptyBody': '门禁打回与 DoD 未通过会沉淀为跨任务教训，派发给后续任务时自动带上',
  'evolution.emptyFiltered': '本工厂暂无相关教训（工作区共 {total} 条）',
  'evolution.emptyFilteredBody': '工作区已有教训，但暂无与本厂角色/阶段匹配的条目；后续任务仍会带上这些经验',
  'evolution.more': '还有 {count} 条',

  /* --------------------------------------------------------- empty states */
  'empty.title': '暂无工厂任务',
  'empty.body': '在对话中让队长调用 factory_plan，工厂计划就会显示在这里',
  'empty.waiting': '等待宿主返回工厂快照…',
  'empty.error': '无法读取工厂状态：{message}',
  'empty.stale': '宿主正在重启，显示最后一份快照',
  'empty.retry': '重试',

  /* ------------------------------------------------------- summary state */
  'state.summary.title': '正在读取完整快照…',
  'state.summary.body': '宿主返回的是工厂索引摘要（只含 id / 名称 / 任务类型 / 阶段 / 更新时间），成员、流水线、工件与 DoD 详情会在下一次轮询后显示',

  /* ------------------------------------------------------------- entries */
  'entry.label': 'Code Factory 驾驶舱',
  'entry.aria': '打开 Code Factory 驾驶舱',
  'entry.badge': '{count}',

  /* ------------------------------------------------- turn-tail summary card */
  'card.title': 'CODE FACTORY',
  'card.stage': '{done}/{total} 阶段',
  'card.members': '{count} 成员',
  'card.dod': 'DoD {passed}/{total}',
  'card.artifacts': '{count} 工件',
  'card.open': '打开驾驶舱',
  'card.updated': '更新于 {time}',
  'card.waiting': '工厂准备中…',

  /* ---------------------------------------------------------------- aria */
  'aria.roster': '团队编制',
  'aria.pipeline': '流程流水线',
  'aria.detail': '工厂详情',
  'aria.progress': '总进度 {percent}%',
  'aria.tabs': '工厂详情页签',
  'aria.role': '角色 {role}',

  /* -------------------------------------------------------------- format */
  'format.none': '—',
  'format.roleUnknown': '未知角色',
  'format.by': '由 {name} 提供',
}

/**
 * codeFactory namespace key union.
 *
 * The key set comes from the object's shape, so no const assertion is needed;
 * the values stay plain `string`, which is what {@link LocaleDictOf} wants.
 */
export type CodeFactoryLocaleKey = keyof typeof zh

/** English dictionary, checked complete against the Chinese source key set. */
export const en: Record<CodeFactoryLocaleKey, string> = {
  'app.brand': 'CODE FACTORY',
  'app.brandSub': 'Multi-agent dev team command centre',
  'app.title': 'Factory cockpit',

  'header.factory': 'Factory',
  'header.factoryNone': 'No factory',
  'header.pickFactory': 'Select factory',
  'header.pickFactoryHint': "this session's factory (or pick from all workspaces)",
  'header.mission': 'MISSION',
  'header.taskType': 'Task type',
  'header.pipeline': 'Pipeline',
  'header.security': 'Security risk',
  'header.securityOn': 'triggered',
  'header.tokens': 'TOKENS',
  'header.artifacts': 'Artifacts',
  'header.dod': 'DoD',
  'header.elapsed': 'Elapsed',
  'header.clock': 'Clock',
  'header.progress': 'Progress',
  'header.refresh': 'Refresh now',
  'header.updatedAt': 'Updated {time}',

  'header.phase.staged': 'Staged',
  'header.phase.running': 'Running',
  'header.phase.halted': 'Halted',
  'header.phase.delivered': 'Delivered',
  'header.phase.discarded': 'Discarded',

  'header.link.idle': 'Idle',
  'header.link.connecting': 'Connecting',
  'header.link.live': 'Live',
  'header.link.stale': 'Host restarting',
  'header.link.error': 'Unreachable',

  'header.scope.session': 'this session',
  'header.scope.picked': 'manual pick',
  'header.scope.index': 'all workspaces (index)',
  'header.scope.hint': 'What the panel is requesting: this session\'s factory (?sessionId=) / the factory you picked (?id=) / the cross-workspace index (the index only feeds the picker and is never shown as a snapshot)',

  'alert.badge': '⚠ {count}',
  'alert.badgeTitle': 'Most urgent: {title} → {next}',
  'alert.aria': 'Items needing a human',
  'alert.more': '{count} more',

  'roster.title': 'TEAM ROSTER',
  'roster.active': '{active}/{total} active',
  'roster.empty': 'No members on the roster yet',
  'roster.tokens': 'tokens',
  'roster.stage': 'Stage',
  'roster.stageNone': 'no stage',
  'roster.model': 'Model',
  'roster.legend.reasoner': 'coding & review',
  'roster.legend.chat': 'non-coding',
  'roster.tier.reasoner': 'reasoner',
  'roster.tier.chat': 'chat',

  'member.status.staged': 'Staged',
  'member.status.idle': 'Idle',
  'member.status.working': 'Working',
  'member.status.rework': 'Rework',
  'member.status.blocked': 'Rejected',
  'member.status.done': 'Done',
  'member.status.error': 'Spawn failed',
  'member.status.removed': 'Removed',

  'role.captain': 'Captain',

  'work.title': 'WORK OUTPUT · real output under workspace/',
  'work.duties': 'Duties',
  'work.route': 'Route',
  'work.session': 'Session',
  'work.spawnError': 'Spawn failed',
  'work.messages': '{count} messages',
  'work.none': 'Pick a role from the roster on the left',
  'work.empty.title': 'This agent has not been dispatched yet',
  'work.empty.body': 'Waiting for the pipeline to reach the stage it owns',
  'work.streamEmpty': 'No collaboration messages for this role yet',
  'work.round': 'R{round}',

  'pipeline.title': 'PIPELINE',
  'pipeline.subtitle': 'gates enforced · stages cannot be skipped',
  'pipeline.empty': 'No pipeline',
  'pipeline.roles': '{count} roles',
  'pipeline.legend.parallel': 'parallel stage',
  'pipeline.legend.approval': 'human approval gate',
  'pipeline.legend.rework': 'rework loop (R = round)',

  'stage.status.pending': 'Pending',
  'stage.status.active': 'Active',
  'stage.status.gate': 'At gate',
  'stage.status.passed': 'Passed',
  'stage.status.rejected': 'Rejected',

  'pipeline.gate.checklist': 'checklist gate',
  'pipeline.gate.keyword': 'keyword gate',
  'pipeline.gate.script': 'script gate',
  'pipeline.gate.composite': 'composite gate',
  'pipeline.gate.dod': 'DoD gate',
  'pipeline.gate.unknown': 'gate unknown',
  'pipeline.gate.unknownHint': 'this stage\'s gate type could not be resolved: the pipeline template is gone and no gate verdict was recorded',

  'tabs.feed': 'Live feed',
  'tabs.artifacts': 'Artifacts {count}',
  'tabs.dod': 'DoD',

  'section.feed': 'Live feed',
  'section.feedNote': '{count} events',
  'section.artifacts': 'Artifacts',
  'section.artifactsNote': '{count} files',
  'section.dod': 'DoD checks',
  'section.dodNote': '{passed}/{total} passed',
  'section.evolution': 'Evolution · cross-task lessons',
  'section.evolutionNote': '{count} lessons',

  'feed.empty.title': 'Waiting for the first factory event',
  'feed.empty.body': 'Once factory_plan stages a factory, collaboration events land here live',
  'feed.round': 'R{round}',
  'feed.stage': 'stage {stage}',
  'feed.endpoint.unparsed': 'unparsed',
  'feed.endpoint.unparsedHint': 'this record\'s sender/recipient could not be parsed — no such party exists in the factory record, so it is shown as-is',

  'feed.kind.system': 'system',
  'feed.kind.dispatch': 'dispatch',
  'feed.kind.reject': 'reject',
  'feed.kind.handoff': 'handoff',
  'feed.kind.report': 'report',
  'feed.kind.blocked': 'blocked',
  'feed.kind.approval': 'approval',

  'artifacts.title': 'ARTIFACTS · registry',
  'artifacts.empty': 'No artifacts under workspace/ yet',
  'artifacts.by': 'by {role}',
  'artifacts.stage': 'stage {stage}',

  'dod.title': 'DEFINITION OF DONE · machine-checked · nothing ships until all pass',
  'dod.empty': 'No DoD checklist yet',
  'dod.passed': 'Passed {passed}/{total}',
  'dod.itemOk': 'pass',
  'dod.itemFail': 'fail',
  'dod.itemSkip': 'n/a',
  'dod.evidence': 'Evidence',

  'evolution.stat.total': 'Total {count}',
  'evolution.stat.recurring': 'Recurring {count}',
  'evolution.stat.resolved': 'Resolved {count}',
  'evolution.count': '×{count}',
  'evolution.countHint': 'Seen {count} times',
  'evolution.resolved': 'resolved',
  'evolution.empty': 'No lessons recorded yet',
  'evolution.emptyBody': 'Gate rejections and failed DoD checks become cross-task lessons, injected into later dispatches automatically',
  'evolution.emptyFiltered': 'No lessons match this factory yet ({total} in the workspace)',
  'evolution.emptyFilteredBody': "The workspace has lessons, but none apply to this factory's roles or stages yet; later tasks still carry them",
  'evolution.more': '{count} more',

  'empty.title': 'No factory yet',
  'empty.body': 'Ask the captain to call factory_plan in chat and the staged plan shows up here',
  'empty.waiting': 'Waiting for the host snapshot…',
  'empty.error': 'Cannot read factory state: {message}',
  'empty.stale': 'Host is restarting — showing the last snapshot',
  'empty.retry': 'Retry',

  'state.summary.title': 'Reading the full snapshot…',
  'state.summary.body': 'The host returned the factory index summary (id / name / task type / phase / updatedAt only); members, pipeline, artifacts and DoD appear after the next poll',

  'entry.label': 'Code Factory cockpit',
  'entry.aria': 'Open the Code Factory cockpit',
  'entry.badge': '{count}',

  'card.title': 'CODE FACTORY',
  'card.stage': '{done}/{total} stages',
  'card.members': '{count} members',
  'card.dod': 'DoD {passed}/{total}',
  'card.artifacts': '{count} artifacts',
  'card.open': 'Open cockpit',
  'card.updated': 'Updated {time}',
  'card.waiting': 'Factory warming up…',

  'aria.roster': 'Team roster',
  'aria.pipeline': 'Pipeline',
  'aria.detail': 'Factory details',
  'aria.progress': 'Overall progress {percent}%',
  'aria.tabs': 'Factory detail tabs',
  'aria.role': 'Role {role}',

  'format.none': '—',
  'format.roleUnknown': 'unknown role',
  'format.by': 'by {name}',
}

/**
 * Translate function over this namespace's key union — the exact shape of the
 * framework's synthesized `t` seat (namespace dictionary union plus the shared
 * `common` vocabulary). Every plugin component bound to `codeFactory` accepts
 * it, whether it arrives as the `t` seat or as a binding from
 * `ctx.locale.bind('codeFactory')`.
 */
export type CodeFactoryTranslate = TranslateNS<typeof CODE_FACTORY_LOCALE_NAMESPACE>

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Code Factory cockpit, entries, and turn summary card copy. */
    codeFactory: CodeFactoryLocaleKey
  }
}
