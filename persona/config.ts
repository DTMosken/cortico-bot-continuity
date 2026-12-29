/**
 * Persona发布的层 2 建议配置；层 3 的 `config.json` 部署值优先。
 * 内容是Persona参数与 session 阶段容量。用哪个模型、模型物理上下文上限
 * 都是 Provider 事实,不在这里。
 */
import type { CognitionConfig } from './cognition.ts';
import type { ConfigGroup } from 'cortico/core/config-schema.ts';
import { SUBAGENTS_DEFAULTS, type SubagentsConfig } from './subagents/config.ts';

/** Persona建议的配置片段(会被 config.json 覆盖) */
export interface PersonaConfig {
  context: {
    /** 用于计算预警阈值和交接笔记预算。 */
    maxTokens: number;
    /** 交接笔记预算占阶段预算的比例。 */
    keepRatio: number;
    /** 超过阶段预算的此比例时先提示；下一批结束时仍超出则交接。 */
    softRatio: number;
    /** 是否把部署 prompts/ 里的首轮对话作为合成开头送进请求。 */
    firstTurn: boolean;
    imageQuality?: number;
  };
  loop: { softCap: number; hardCap: number };
  memo: { residentCap: number; activeCap: number };
  tick: {
    dayIntervalMinutes: [number, number];
    nightIntervalMinutes: number | null;
    nightStartHour: number;
    nightEndHour: number;
  };
  dream: { maxRounds: number; softRounds?: number; maxInputTokens?: number; maxInputBytes?: number; maxRetries?: number; retryDelaySec?: number; maxBatches?: number;
    materialRetentionDays?: number; traceRetentionDays?: number; recordDetailedTrace?: boolean };
  cognition: CognitionConfig;
  subagents: SubagentsConfig;
  appraisal: {
    provider: 'random' | 'laya' | 'jev';
    debugLog: boolean;
    laya: {
      idleTtlMinutes: number;
      variant: 'english' | 'multilingual';
      pythonExecutable: string;
    };
    jev: { allowRemoteText: boolean; endpoint: string; timeoutMs: number; source?: 'typesafe' | 'openrouter' | 'custom'; model?: string };
  };
}

export type JevSource = NonNullable<PersonaConfig['appraisal']['jev']['source']>;
export const TYPESAFE_JEV_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
export const OPENROUTER_JEV_ENDPOINT = 'https://openrouter.ai/api/alpha/decisions';
export const DEFAULT_DECISION_MODELS = { typesafe: 'jev-latest', openrouter: '~typesafe/jev-latest', custom: 'jev-latest' };
export const OPENROUTER_LUNA_MODEL = 'openai/gpt-6-luna-decisions';

export function decisionModel(config: PersonaConfig['appraisal']['jev']): string {
  return config.model?.trim() || DEFAULT_DECISION_MODELS[jevSource(config)];
}

export function decisionModelPresets(source: JevSource): Array<{ value: string; label: string }> {
  return [
    { value: DEFAULT_DECISION_MODELS[source], label: 'JEV' },
    ...(source === 'openrouter' ? [{ value: OPENROUTER_LUNA_MODEL, label: 'Luna Decisions' }] : []),
  ];
}

export function jevSource(config: PersonaConfig['appraisal']['jev']): JevSource {
  if (config.source) return config.source;
  if (config.endpoint === TYPESAFE_JEV_ENDPOINT) return 'typesafe';
  if (config.endpoint.includes('openrouter.ai')) return 'openrouter';
  return 'custom';
}

export function jevSecretName(source: JevSource): string {
  return source === 'openrouter' ? 'CORTICO_JEV_OPENROUTER_API_KEY'
    : source === 'typesafe' ? 'CORTICO_JEV_TYPESAFE_API_KEY' : 'CORTICO_JEV_API_KEY';
}

/**
 * 这份Persona声明的可调项。控制台只按 JSON Schema 渲染,不解释
 * "memo 三级缓存""梦"等人格概念。
 *
 * 模型不归Persona:用哪个模型、怎么想整组归 Provider,它拿不到也不问。
 */
export const PERSONA_CONFIG_GROUP: ConfigGroup = {
  // id 是配置组的实例身份;同一进程中的多个 bot 必须可区分。
  id: 'continuity',
  // owner 是**角色**,词表由框架定(core / persona / module:*)。它回答的是
  // "这组参数归四分法里的哪一块",不包含具体实现名称。
  owner: 'persona',
  schema: {
    type: 'object',
    title: '认知节奏',
    description: '一个 session 阶段有多长、一次唤醒能行动几轮、备忘分层容量、作息与梦的成本边界。',
    properties: {
      'context.maxTokens': {
        type: 'integer',
        title: '上下文阶段预算',
        minimum: 8000,
        maximum: 2_000_000,
        multipleOf: 1000,
        'x-suffix': 'tok',
        'x-hot': true,
        description:
          '上下文超过阶段预算 × 软阈值比例时先提示；下一批结束时仍超出则交接，并启动后台整理。'
          + '模型窗口与单次输出上限在「模型供应商」页配置；达到模型硬限制时由 Core 强制交接。',
      },
      'context.keepRatio': {
        type: 'number',
        title: '交接保留比例',
        minimum: 0.05,
        maximum: 0.9,
        multipleOf: 0.01,
        'x-suffix': '×',
        'x-hot': true,
        description: '交接笔记的 token 预算 = 阶段预算 × 此比例。笔记保留最近内容。',
      },
      'context.softRatio': {
        type: 'number',
        title: '软阈值比例',
        minimum: 0.1,
        maximum: 1,
        multipleOf: 0.01,
        'x-suffix': '×',
        'x-hot': true,
        description: '上下文预警阈值 = 阶段预算 × 此比例。',
      },
      'context.imageQuality': {
        type: 'integer', title: '上下文图片质量', minimum: 0, maximum: 100, 'x-hot': true,
        description: '新图片首次进入主会话时生成 WebP 预览，长边最多 1600 像素。默认 82，越低通常越省流量，设为 0 关闭。保留原图，已进入会话的图片不变。',
      },
      'context.firstTurn': {
        type: 'boolean',
        title: '合成首轮对话',
        'x-hot': true,
        description: '把部署 prompts/ 里的首轮对话(FIRST_TURN_USER / THINKING / REPLY)作为合成开头送进每次请求,不写入 session;内容为空时不送。',
      },
      'loop.softCap': {
        type: 'integer',
        title: '工具循环软上限',
        minimum: 1,
        maximum: 100,
        multipleOf: 1,
        'x-suffix': '轮',
        'x-hot': true,
        description: '单次唤醒行动到这一轮,追加一条疲劳提示。',
      },
      'loop.hardCap': {
        type: 'integer',
        title: '工具循环硬上限',
        minimum: 1,
        maximum: 200,
        multipleOf: 1,
        'x-suffix': '轮',
        'x-hot': true,
        description: '到这一轮直接结束本次唤醒。应 ≥ 软上限。',
      },
      'memo.residentCap': {
        type: 'integer',
        title: 'memo 常驻条数',
        minimum: 1,
        maximum: 50,
        multipleOf: 1,
        'x-suffix': '条',
        'x-hot': true,
        description: 'MEMORY 2 常驻区容量；前缀包含这一层的全文。',
      },
      'memo.activeCap': {
        type: 'integer',
        title: 'memo active 条数',
        minimum: 1,
        maximum: 200,
        multipleOf: 1,
        'x-suffix': '条',
        'x-hot': true,
        description: 'memo/active/ 区容量(前缀只列文件名那层)。',
      },
      'tick.dayIntervalMinutes': {
        type: 'array',
        title: '白天 tick 间隔 [最小,最大]',
        items: { type: 'integer', minimum: 1, maximum: 1440 },
        minItems: 2,
        maxItems: 2,
        'x-suffix': 'min',
        'x-hot': true,
        description: '白天两次主动 tick 的间隔在此区间内取随机。',
      },
      'tick.nightIntervalMinutes': {
        type: 'integer',
        title: '深夜 tick 间隔',
        minimum: 0,
        maximum: 1440,
        multipleOf: 1,
        nullable: true,
        'x-suffix': 'min',
        'x-hot': true,
        description: '深夜 tick 间隔分钟;留空(null)或 0＝深夜完全不 tick。',
      },
      'tick.nightStartHour': {
        type: 'integer',
        title: '深夜起始',
        minimum: 0,
        maximum: 23,
        multipleOf: 1,
        'x-suffix': '点',
        'x-hot': true,
        description: '深夜起始整点(含)。',
      },
      'tick.nightEndHour': {
        type: 'integer',
        title: '深夜结束',
        minimum: 0,
        maximum: 23,
        multipleOf: 1,
        'x-suffix': '点',
        'x-hot': true,
        description: '深夜结束整点。',
      },
      'dream.maxRounds': {
        type: 'integer',
        title: '梦 fork 轮数上限',
        minimum: 1,
        maximum: 200,
        multipleOf: 1,
        'x-suffix': '轮',
        'x-hot': true,
        description: '梦的硬结束轮次；软提示不会增加硬上限之外的请求。',
      },
      'appraisal.provider': {
        type: 'string',
        title: '即时评估方式',
        enum: ['random', 'laya', 'jev'],
        'x-hot': true,
      },
      'appraisal.debugLog': {
        type: 'boolean',
        title: '记录即时评估输出',
        'x-hot': true,
        description: '将来源、模型变体和 8 项评分写入运行日志；不包含消息原文或发送者信息。',
      },
      'appraisal.laya.idleTtlMinutes': {
        type: 'integer',
        title: 'Laya 空闲释放时间',
        minimum: 0,
        multipleOf: 1,
        'x-suffix': 'min',
        'x-hot': true,
        description: 'Laya 在最后一次评估后保留的分钟数；与其他使用者共用时取最长 TTL。',
      },
      'appraisal.laya.variant': {
        type: 'string',
        title: 'Laya 模型',
        enum: ['english', 'multilingual'],
        'x-hot': true,
        description: 'english 使用本地 ONNX 运行时；multilingual 使用 Conda 中的官方 Python 模型。',
      },
      'appraisal.laya.pythonExecutable': {
        type: 'string',
        title: '多语言 Laya Python 环境',
        'x-options': 'continuity-conda-python',
        'x-hot': true,
        description: '仅 multilingual 使用；从本机 Conda 环境清单中选择，运行时直接启动该环境的 Python。',
      },
      'appraisal.jev.allowRemoteText': {
        type: 'boolean',
        title: '允许远程模型处理文本',
        'x-hot': true,
        description: '发送脱敏后的当前消息及近期历史；开启 STATE 行动审核时还包括适用约束、必要工具参数和文件差异。',
      },
      'appraisal.jev.source': {
        type: 'string',
        title: '决策服务',
        enum: ['typesafe', 'openrouter', 'custom'],
        'x-hot': true,
      },
      'appraisal.jev.model': {
        type: 'string',
        title: '决策模型',
        description: '留空使用该服务的默认 JEV 模型。',
        'x-hot': true,
      },
      'appraisal.jev.endpoint': {
        type: 'string',
        title: '自定义决策服务地址',
        'x-hot': true,
        description: '服务须接受 SystemOne 的 state、questions 并返回按问题名索引的 answers。',
      },
      'appraisal.jev.timeoutMs': {
        type: 'integer',
        title: '决策请求超时',
        minimum: 100,
        maximum: 5_000,
        multipleOf: 100,
        'x-suffix': 'ms',
        'x-hot': true,
        description: '远程评估的最长等待时间；失败时标记评估不可用。',
      },
    },
  },
};

/** 每次发言后参与意愿乘以的默认系数。 */
export const PARTICIPATION_DECAY_DEFAULT = 0.95;

export const DEFAULT_IMAGE_QUALITY = 82;
export const PERSONA_DEFAULTS: PersonaConfig = {
  context: { maxTokens: 128000, keepRatio: 0.1, softRatio: 0.85, firstTurn: false, imageQuality: DEFAULT_IMAGE_QUALITY },
  loop: { softCap: 8, hardCap: 16 },
  // MEMORY 2 的三层容量(7±2 的 7)
  memo: { residentCap: 7, activeCap: 21 },
  // 作息:白天随机间隔 tick,深夜放缓
  tick: { dayIntervalMinutes: [30, 60], nightIntervalMinutes: 120, nightStartHour: 0, nightEndHour: 8 },
  dream: { maxRounds: 60, softRounds: 40, maxInputTokens: 128000, maxInputBytes: 10 * 1024 * 1024,
    materialRetentionDays: 30, traceRetentionDays: 7, recordDetailedTrace: false, maxRetries: 2, retryDelaySec: 30, maxBatches: 3 },
  cognition: { stateReminderBatches: 10, participationDecay: PARTICIPATION_DECAY_DEFAULT, blacklist: [], whitelist: [], stateReview: { enabled: false } },
  subagents: structuredClone(SUBAGENTS_DEFAULTS),
  appraisal: {
    provider: 'random',
    debugLog: false,
    laya: { idleTtlMinutes: 5, variant: 'english', pythonExecutable: '' },
    jev: { allowRemoteText: false, endpoint: 'https://api.typesafe.ai/v1/systemone', timeoutMs: 1000, model: '' },
  },
};

const integer = (title: string, minimum: number, maximum: number, suffix: string) =>
  ({ type: 'integer' as const, title, minimum, maximum, 'x-suffix': suffix, 'x-hot': true });
Object.assign(PERSONA_CONFIG_GROUP.schema.properties, {
  'dream.softRounds': integer('梦收尾提示轮次', 1, 200, '轮'),
  'dream.maxRetries': { ...integer('中断后最多重试次数', 0, 10, '次'), description: '未确认收尾时重新整理未完成材料；0 关闭自动重试。' },
  'dream.maxBatches': { ...integer('每次最多整理批数', 1, 20, '批'), description: '确认处理了材料后继续整理下一批；未确认、没有进展或达到批数上限时停止。1 关闭连续整理。' },
  'dream.retryDelaySec': integer('中断重试间隔', 0, 3600, '秒'),
  'dream.maxInputTokens': { ...integer('梦初始输入预算（本地估算）', 8000, 2000000, 'tok'), description: '包含前缀、引导、当前 STATE 和材料目录；后续工具结果及服务端工具声明不计入此初始预算。' },
  'dream.maxInputBytes': { ...integer('梦初始输入字节预算（本地估算）', 1024, 1024 * 1024 * 1024, 'B'), description: '包含初始上下文 JSON、图片引用和工具声明；不含按需读取的图片、provider 额外字段及后续工具结果。' },
  'dream.materialRetentionDays': integer('已完成原始材料保留时间', 1, 3650, '天'),
  'dream.traceRetentionDays': integer('详细追踪保留时间', 1, 365, '天'),
  'dream.recordDetailedTrace': { type: 'boolean', title: '记录详细工具追踪', 'x-hot': true },
  'cognition.stateReminderBatches': { ...integer('STATE 重复提醒间隔', 0, 10000, '批'), description: '每隔多少次投递提醒一次STATE；0 关闭重复提醒。' },
  'cognition.stateReview.enabled': { type: 'boolean', title: '强化STATE约束', description: '需要决策服务', 'x-hot': true },
  'cognition.participationDecay': { type: 'number', title: '参与度衰减', minimum: 0.8, maximum: 1, multipleOf: 0.01, 'x-hot': true },
  ...Object.fromEntries(['blacklist', 'whitelist'].map((name) => [`cognition.${name}`, {
    type: 'array', title: name === 'blacklist' ? '黑名单' : '白名单', maxItems: 500,
    items: { type: 'object', properties: {
      id: { type: 'string' }, label: { type: 'string' }, enabled: { type: 'boolean' },
      match: { type: 'object', properties: Object.fromEntries(['world', 'eventType', 'sceneKind', 'sceneKey', 'senderKey'].map((key) => [key, {
        oneOf: [{ type: 'string', maxLength: 200 }, { type: 'object', required: ['kind', 'pattern', 'ignoreCase'], additionalProperties: false,
          properties: { kind: { const: 'regex' }, pattern: { type: 'string', maxLength: 200 }, ignoreCase: { type: 'boolean', default: false } } }],
      }])) },
    } }, 'x-hot': true,
  }])),
});

export const COGNITION_CONFIG_GROUP: ConfigGroup = { id: 'continuity-cognition', owner: 'persona', schema: {
  type: 'object', title: '认知帧', properties: Object.fromEntries(Object.entries(PERSONA_CONFIG_GROUP.schema.properties)
    .filter(([path]) => path.startsWith('appraisal.') || path.startsWith('cognition.'))),
} };
export const DREAM_CONFIG_GROUP: ConfigGroup = { id: 'continuity-dream', owner: 'persona', schema: {
  type: 'object', title: '梦', properties: Object.fromEntries(Object.entries(PERSONA_CONFIG_GROUP.schema.properties)
    .filter(([path]) => path.startsWith('dream.') || path === 'context.keepRatio')),
} };
export const GENERAL_CONFIG_GROUP: ConfigGroup = { id: 'continuity-general', owner: 'persona', schema: {
  type: 'object', title: '配置', properties: Object.fromEntries(Object.entries(PERSONA_CONFIG_GROUP.schema.properties)
    .filter(([path]) => !COGNITION_CONFIG_GROUP.schema.properties[path] && !DREAM_CONFIG_GROUP.schema.properties[path])),
} };

export function dreamConfig(raw: PersonaConfig['dream']): Required<PersonaConfig['dream']> {
  const merged = { ...PERSONA_DEFAULTS.dream, ...raw } as Required<PersonaConfig['dream']>;
  if (raw.softRounds === undefined) merged.softRounds = Math.min(merged.softRounds, merged.maxRounds);
  return merged;
}
