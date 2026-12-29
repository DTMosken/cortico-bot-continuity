/** Tool handlers review actions before side effects; pending actions live only for their turn. */
import { randomUUID, createHash } from 'node:crypto';
import { decodeText, readTextFile } from 'cortico/core/util.ts';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { CoreApi, ToolCallContext, ToolDef, ToolOutcome, ToolSpec } from 'cortico/core/types.ts';
import type { GitWorkspaceMemory } from '../base/persona/memory.ts';
import { fileReadView, grepFileText, isBlobRead } from '../base/persona/workspaceTools.ts';
import type { Appraiser } from './appraisal.ts';
import { itemText, type ContextRecord } from 'cortico/protocol/open-responses/context.ts';
import { appliesTo, needsStateMigration, STATE_PATH, StateDocuments, UPDATE_STATE_SPEC, type StateSnapshot } from './state-document.ts';
import { retryBusy } from 'cortico/core/fs-busy.ts';

export const RESOLVE_STATE_SPEC: ToolSpec = {
  name: 'state_review_resolve', tags: ['flow'],
  description: 'Use proceed with a reason to execute the unchanged action once, or cancel to discard it. In main, when the receipt allows a rewrite, call the same sending tool in the very next response changing only text. This replaces the staged message and triggers a fresh review without cancel. For other changes, cancel first. Ending the turn discards pending actions. Skipped calls are never replayed.',
  parameters: { type: 'object', properties: {
    id: { type: 'string' }, decision: { type: 'string', enum: ['cancel', 'proceed'] }, reason: { type: 'string' },
  }, required: ['id', 'decision'] },
};

interface TurnReview { enabled: boolean; failed: boolean; needsReceiptRound?: number }
interface Metadata { migrationNotified: boolean; migrationPending: boolean; outageNotified: boolean; scopeMigrationNotified?: boolean }
interface Pending {
  id: string; role: string; tool: ToolDef; args: Record<string, unknown>; stateRevision: string;
  targetRevision: string; target: () => string; rewriteRound?: number;
}

function revisesMessage(item: Pending, tool: ToolDef, args: Record<string, unknown>, round?: number): boolean {
  if (round === undefined || round !== item.rewriteRound || tool.name !== item.tool.name || !tool.tags.includes('speak')) return false;
  const { text, ...rest } = args;
  const { text: original, ...previous } = item.args;
  return typeof text === 'string' && !!text.trim() && text.trim() !== String(original).trim() && isDeepStrictEqual(rest, previous);
}
interface ReviewOptions {
  memory: GitWorkspaceMemory; appraiser: Appraiser; enabled: () => boolean; core: () => CoreApi | null;
  speechContext: (name: string, args: Record<string, unknown>) => { scene?: string | null; target?: unknown; recentDialogue: unknown[] };
  readOverride: (path: string, role: string) => string | null;
  wholeReadFallbackChars?: () => number;
  onPromptChanged?: () => void;
  dataDir?: string;
}
export type ReadReview = (name: string, args: Record<string, unknown>) => { read: Record<string, unknown>; revision: string } | undefined;
interface PreparedAction { action: Record<string, unknown>; history: unknown[]; target: () => string }
type FileSnapshot = { kind: 'file'; revision: string; bytes: number; text?: string }
  | { kind: 'missing' | 'directory' | 'unavailable' };
const hash = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const outputText = (value: string | ToolOutcome): string => typeof value === 'string' ? value : value.text;
const effects = (tool: ToolSpec): boolean => tool.tags.some(tag => ['write', 'speak', 'act'].includes(tag));
const integer = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value)
  : typeof value === 'string' && /^-?\d+$/.test(value.trim()) ? parseInt(value, 10) : undefined;

/** Flow control and draft cancellation do not request action review. */
export function bypassesStateReview(tool: ToolSpec, args: Record<string, unknown>): boolean {
  return tool.tags.includes('flow') || tool.name === 'qq_confirm' && args.decision === 'cancel';
}

/** Optional evidence keeps recent complete entries that fit the shared budget. */
export function recentReviewEvidence(snapshot: readonly ContextRecord[], names: ReadonlySet<string>, maxChars = 8000, includeEvents = false): unknown[] {
  const calls = new Map<string, { tool: string; args: unknown }>();
  const evidence: unknown[] = [];
  for (const { item, context } of snapshot) {
    if (includeEvents && item.type === 'function_call_output' && context.frame?.events.length) {
      const text = itemText(item);
      evidence.push({ tool: 'external_event_frame', ...(context.ts ? { at: context.ts } : {}),
        events: context.frame.events.map(event => ({ source: event.source, type: event.type, at: event.ts,
          text: text.slice(event.start, event.start + event.chars) })) });
      continue;
    }
    if (item.type === 'function_call' && names.has(item.name)) {
      try { calls.set(item.call_id, { tool: item.name, args: JSON.parse(item.arguments) }); }
      catch { /* Invalid model arguments have no usable evidence. */ }
    } else if (item.type === 'function_call_output' && calls.has(item.call_id)) {
      const result = itemText(item);
      if (/^\[state review (?:staged|waiting|stopped|failed)\]/u.test(result)) continue;
      evidence.push({ ...calls.get(item.call_id), ...(context.ts ? { at: context.ts } : {}), result });
    }
  }
  let chars = 0;
  const kept: unknown[] = [];
  for (let index = evidence.length - 1; index >= 0; index--) {
    const size = JSON.stringify(evidence[index]).length;
    if (chars + size > maxChars) continue;
    chars += size; kept.unshift(evidence[index]);
  }
  const omitted = evidence.length - kept.length;
  return [...(omitted ? [{ omittedEarlierToolReceipts: omitted }] : []), ...kept];
}

export class StateReview {
  readonly documents: StateDocuments;
  private readonly turns = new Map<string, TurnReview>();
  private readonly pending = new Map<string, Pending>();
  private readonly stateReadRanges = new Map<string, { revision: string; ranges: Array<[number, number]> }>();
  private readonly stateReads = new Map<string, string>();
  private readonly metadataFile?: string;
  private metadata: Metadata = { migrationNotified: false, migrationPending: false, outageNotified: false };
  private draft: { args: Record<string, unknown>; revision: string } | null = null;
  private failureReason = '';
  private diagnostic = '';

  constructor(private readonly options: ReviewOptions) {
    this.documents = new StateDocuments(options.memory);
    this.metadataFile = options.dataDir ? join(options.dataDir, 'continuity', 'state-review.json') : undefined;
    if (this.metadataFile && existsSync(this.metadataFile)) this.metadata = JSON.parse(readTextFile(this.metadataFile));
  }

  private save(): void {
    const file = this.metadataFile;
    if (!file) return;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file + '.tmp', JSON.stringify(this.metadata) + '\n');
    retryBusy(() => renameSync(file + '.tmp', file));
  }

  unavailable(): string | null { return this.options.appraiser.reviewUnavailable(); }
  status(): { enabled: boolean; available: boolean; reason: string; status: string; migrationPending: boolean } {
    const unavailable = this.unavailable();
    const enabled = this.options.enabled();
    const snapshot = enabled ? this.documents.read() : null;
    const failed = !!this.failureReason;
    const waiting = enabled && !this.resolverAvailable('main');
    return { enabled, available: !unavailable, reason: unavailable ?? snapshot?.error ?? (snapshot?.needsScopeMigration ? '约束缺少适用范围，请使用“迁移旧约束”；当前使用完整 STATE' : failed ? this.failureReason : waiting ? '主线程工具表待刷新；当前按连续状态提示执行' : ''),
      status: !enabled ? '关闭' : unavailable ? '不可用' : snapshot?.error ? '文档格式错误'
        : snapshot?.raw.trim() && (!snapshot.structured || snapshot.needsScopeMigration) ? '待整理约束' : failed ? '故障回退' : waiting ? '待刷新工具' : '已开启',
      migrationPending: !!snapshot && needsStateMigration(snapshot) };
  }

  /** Returns the STATE snapshot it checked, so a caller can review against the same read. */
  begin(role: string): StateSnapshot {
    if (!this.turns.has(role)) this.turns.set(role, { enabled: this.options.enabled(), failed: false });
    const snapshot = this.documents.read();
    this.checkMigration(snapshot, this.turns.get(role)!.enabled);
    const error = this.turns.get(role)!.enabled ? snapshot.error ?? this.unavailable() ?? '' : '';
    if (error && error !== this.diagnostic) this.options.core()?.injectInternal('[system/state-review] 行动审核不可用：' + error, 'state-review');
    this.diagnostic = error;
    return snapshot;
  }

  private checkMigration(snapshot: StateSnapshot, enabled: boolean): void {
    if (!needsStateMigration(snapshot) && this.metadata.migrationPending) { this.metadata.migrationPending = false; this.save(); }
    const notice = snapshot.needsScopeMigration ? 'scopeMigrationNotified' : 'migrationNotified';
    if (enabled && !this.unavailable() && (!snapshot.structured || snapshot.needsScopeMigration) && !snapshot.error
      && snapshot.raw.trim()) {
      const notify = !this.metadata[notice];
      if (notify || !this.metadata.migrationPending) { this.metadata[notice] = true; this.metadata.migrationPending = true; this.save(); }
      if (notify) this.options.core()?.injectInternal('[system/state-review] STATE 需要整理行动约束及适用范围，当前继续使用完整提示词。可在认知帧面板使用“迁移旧约束”。', 'state-review-migration');
    }
  }

  text(role: string): string {
    const snapshot = this.documents.read();
    const enabled = this.turns.get(role)?.enabled ?? this.options.enabled();
    return role === 'main' && enabled && snapshot.structured && !snapshot.needsScopeMigration ? snapshot.text : snapshot.raw;
  }
  reviewing(role: string, snapshot: StateSnapshot): boolean {
    const turn = this.turns.get(role);
    return !!turn?.enabled && !turn.failed && this.resolverAvailable(role) && !this.unavailable() && snapshot.structured && !snapshot.needsScopeMigration;
  }
  private resolverAvailable(role: string): boolean {
    const core = this.options.core();
    return role !== 'main' || !core || core.toolsTagged('flow').has(RESOLVE_STATE_SPEC.name);
  }

  changed(): void {
    if (!this.options.enabled()) this.pending.clear();
    this.checkMigration(this.documents.read(), this.options.enabled());
    this.options.core()?.injectInternal(`[system/state-review] 审核已${this.options.enabled() ? '开启，下轮 turn 或下次 Dream 生效' : '关闭，未执行的暂存已取消，需要时请重新提交'}；工具显示随现有前缀／工具表刷新更新。`, 'state-review');
  }
  end(role: string): void {
    this.turns.delete(role);
    this.stateReads.delete(role);
    this.stateReadRanges.delete(role);
    for (const [id, pending] of this.pending) if (pending.role === role) this.pending.delete(id);
    if (role === 'main') this.draft = null;
  }

  updateTool(): ToolDef {
    return { ...UPDATE_STATE_SPEC, handler: async (args, context) => {
      if (context.role !== 'dream') return '[state update failed] Dream only.';
      try {
        const revision = args.expectedRevision ?? this.stateReads.get(context.role);
        if (revision === undefined) return '[state update failed] Read STATE.md in full before updating it.';
        const next = this.documents.update(args, revision);
        this.stateReads.set(context.role, next.revision);
        if (this.metadata.migrationPending) { this.metadata.migrationPending = false; this.save(); }
        return `[written] ${STATE_PATH}\nSTATE revision: ${next.revision}`;
      } catch (error) { return `[state update failed] ${String(error)}`; }
    } };
  }

  resolveTool(): ToolDef {
    return { ...RESOLVE_STATE_SPEC, handler: async (args, context) => {
      const item = typeof args.id === 'string' ? this.pending.get(args.id) : undefined;
      if (!item || item.role !== context.role) return '[state review failed] Unknown or expired staged ID in this session; resubmit the original tool if needed.';
      if (args.decision !== 'proceed' && args.decision !== 'cancel') return '[state review failed] Use cancel or proceed.';
      if (args.decision === 'cancel') { this.pending.delete(item.id); return '[state review cancelled] Nothing executed; resubmit changed actions using the original tool.'; }
      if (typeof args.reason !== 'string' || !args.reason.trim()) return '[state review failed] A nonempty reason for proceeding is required.';
      if (context.signal?.aborted) return '[state review failed] Call aborted.';
      if (!this.options.enabled() || this.documents.read().revision !== item.stateRevision || item.target() !== item.targetRevision || !this.available(item.tool, context.role)) {
        this.pending.delete(item.id);
        return '[state review failed] Mode, STATE, target or tool availability changed. Read current content and resubmit.';
      }
      this.pending.delete(item.id);
      return this.execute(item.tool, item.args, context);
    } };
  }

  private available(tool: ToolDef, role: string): boolean {
    const core = this.options.core();
    return role !== 'main' || !core || tool.tags.some(tag => core.toolsTagged(tag).has(tool.name));
  }

  wrap(tools: ToolDef[], role: string, readReview?: ReadReview): ToolDef[] {
    const reviewed: ToolDef[] = tools.map(tool => tool.name === RESOLVE_STATE_SPEC.name ? tool : { ...tool, handler: async (args, context) => {
      const snapshot = this.begin(role);
      const turn = this.turns.get(role)!;
      const constraints = this.reviewing(role, snapshot) && !bypassesStateReview(tool, args)
        ? snapshot.constraints.filter(rule => appliesTo(rule, role, tool)) : [];
      let replaced: Pending | undefined;
      if (effects(tool) && !(tool.name === 'qq_confirm' && args.decision === 'cancel')) {
        const pending = [...this.pending.values()].filter(item => item.role === role);
        if (pending.length === 1 && constraints.length && pending[0].stateRevision === snapshot.revision
          && revisesMessage(pending[0], tool, args, context.round)) {
          replaced = pending[0];
        } else if (pending.length) {
          if (tool.tags.includes('speak')) turn.needsReceiptRound = context.round;
          return '[state review waiting] A preceding action is staged. Nothing executed. Use state_review_resolve to cancel or proceed with a reason before retrying other actions.';
        }
      }
      if (!constraints.length) return this.execute(tool, args, context);
      const prepared = this.prepare(tool, args, role, readReview);
      const targetRevision = prepared.target();
      const assessment = await this.options.appraiser.reviewAction(prepared.action, constraints, prepared.history, undefined, context.log.child('state-review'));
      if (context.signal?.aborted || this.turns.get(role) !== turn) return '[state review stopped] Turn ended; nothing executed.';
      if (this.documents.read().revision !== snapshot.revision || prepared.target() !== targetRevision || !this.available(tool, role)) return '[state review stopped] STATE, target or tool availability changed during review. Read current content and resubmit.';
      if (replaced && !this.pending.delete(replaced.id)) return '[state review stopped] Staged message expired during review. Nothing executed.';
      if (assessment.kind === 'unavailable') {
        const wasFailed = !!this.failureReason;
        turn.failed = true; this.failureReason = assessment.reason;
        if (!wasFailed) this.options.onPromptChanged?.();
        let notice = '';
        if (!this.metadata.outageNotified) {
          this.metadata.outageNotified = true; this.save();
          notice = `[system/state-review] 审核失败：${assessment.reason}。本轮按现有 STATE 提示继续执行；你可以通知维护者。\n`;
        }
        const result = await this.execute(tool, args, context);
        return notice ? { ...(typeof result === 'string' ? {} : result), text: notice + outputText(result) } : result;
      }
      if (assessment.kind === 'reviewed') {
        const wasFailed = !!this.failureReason;
        this.failureReason = '';
        if (wasFailed) this.options.onPromptChanged?.();
        if (this.metadata.outageNotified) { this.metadata.outageNotified = false; this.save(); }
      }
      const conflicts = assessment.kind === 'reviewed' ? constraints.filter(rule => assessment.choices[rule.id] !== 'allow') : constraints;
      if (!conflicts.length) return this.execute(tool, args, context);
      if (!this.options.enabled()) return '[state review stopped] Review was disabled; nothing executed. Resubmit if still needed.';
      const id = randomUUID();
      turn.needsReceiptRound = context.round;
      const rewriteRound = role === 'main' && context.round !== undefined && tool.tags.includes('speak')
        && tool.name !== 'qq_draft' && tool.name !== 'qq_confirm' && typeof args.text === 'string' && args.text.trim()
        ? context.round + 1 : undefined;
      this.pending.set(id, { id, role, tool, args: structuredClone(args), stateRevision: snapshot.revision, targetRevision, target: prepared.target, rewriteRound });
      const findings = conflicts.map(rule => {
        const choice = assessment.kind === 'reviewed' ? assessment.choices[rule.id] : 'insufficient';
        return `- ${rule.id}（${choice === 'remind' ? '疑似冲突' : '信息不足'}）：${rule.instruction}`
          + (rule.exceptions ? `\n  适用例外：${rule.exceptions}` : '');
      });
      return `[state review staged] ${tool.name} 已暂存，尚未执行。\n`
        + `暂存 ID：${id}\n待核对的约束：\n${findings.join('\n')}\n`
        + (assessment.kind === 'insufficient' ? `审核信息不足：${assessment.reason}\n` : '')
        + (rewriteRound !== undefined
          ? '改稿时，下一次响应直接用同一工具，只改 text，其他参数保持原样。新稿替换旧稿并重新审核，无需先取消。放弃可直接结束回合。原样发送须用 state_review_resolve 选择 proceed 并针对上述约束说明理由。其他修改先用 cancel 取消。'
          : '如需坚持执行，请先针对上述约束说明理由。通过 state_review_resolve 取消或填写理由后坚持执行。修改时先取消，再用原工具提交新参数。');
    } });
    const end = role === 'main' && reviewed.find(tool => tool.name === 'end_turn');
    if (end) {
      const finish = end.handler;
      end.handler = async (args, context) => {
        // Core reads endsTurn after the handler. Keep the barrier, but let the next response handle the receipt.
        end.endsTurn = context.round === undefined || this.turns.get(role)?.needsReceiptRound !== context.round;
        if (!end.endsTurn) return '[end_turn skipped] Check the preceding receipt before deciding how to proceed.';
        return finish(args, context);
      };
    }
    return reviewed;
  }

  prepare(tool: ToolDef, args: Record<string, unknown>, role: string, readReview?: ReadReview): PreparedAction {
    const prepared = prepareStateAction(this.options, tool, args, role, readReview, this.draft);
    return tool.name === 'qq_confirm' ? { ...prepared, target: () => this.draft?.revision ?? '' } : prepared;
  }

  private async execute(tool: ToolDef, args: Record<string, unknown>, context: ToolCallContext): Promise<string | ToolOutcome> {
    const state = tool.name === 'read_file' && this.options.memory.normalize(String(args.path ?? '')) === STATE_PATH ? this.documents.read() : null;
    let result: string | ToolOutcome | undefined;
    try {
      result = await tool.handler(args, context);
    } finally {
      if (tool.tags.includes('speak') && (result === undefined || (typeof result !== 'string' && result.failed)
        || /^\[send (?:failed|denied)\]/u.test(outputText(result)))) {
        const turn = this.turns.get(context.role);
        if (turn) turn.needsReceiptRound = context.round;
      }
    }
    const text = outputText(result);
    if (tool.name === 'qq_draft' && text.startsWith('[draft staged')) this.draft = { args: structuredClone(args), revision: randomUUID() };
    if (tool.name === 'qq_confirm' && (args.decision === 'cancel' || /^\[sent/u.test(text))) this.draft = null;
    if (tool.endsTurn) this.end(context.role);
    if (state && this.documents.read().revision === state.revision) {
      const view = fileReadView(String(args.path ?? ''), state.raw, args, this.options.wholeReadFallbackChars?.() ?? Infinity);
      if (text === view.receipt && view.completeLines) {
        const previous = this.stateReadRanges.get(context.role);
        const ranges = previous?.revision === state.revision ? previous.ranges : [];
        ranges.push([view.start, view.end]); ranges.sort((a, b) => a[0] - b[0]);
        let covered = 0;
        for (const [start, end] of ranges) { if (start > covered + 1) break; covered = Math.max(covered, end); }
        this.stateReadRanges.set(context.role, { revision: state.revision, ranges });
        if (covered >= view.total) this.stateReads.set(context.role, state.revision);
      }
    }
    return result;
  }
}

/** Produces review input without executing a handler, also used by isolated migration replays. */
export function prepareStateAction(options: Pick<ReviewOptions, 'memory' | 'core' | 'speechContext' | 'readOverride' | 'wholeReadFallbackChars'>,
  tool: ToolSpec, args: Record<string, unknown>, role: string, readReview?: ReadReview,
  draft: { args: Record<string, unknown>; revision: string } | null = null): PreparedAction {
  const action: Record<string, unknown> = { tool: tool.name, args };
  const core = options.core();
  const history = role === 'main' && core && effects(tool)
    ? recentReviewEvidence(core.sessionInfo(role).snapshot ?? [], new Set([...core.toolsTagged('read'), ...core.toolsTagged('act')]), 8000, true) : [];
  if (tool.tags.includes('speak')) {
    const { recentDialogue, ...scene } = options.speechContext(tool.name, args);
    const reply = tool.name === 'qq_confirm' ? draft?.args.reply_to : args.reply_to ?? args.reply_message_id;
    const replyId = reply === undefined ? '' : String(reply).replace(/^#/u, '');
    const necessary = recentDialogue.filter((item, index) => index === recentDialogue.length - 1
      || !!replyId && !!item && typeof item === 'object' && String((item as { messageId?: unknown }).messageId ?? '') === replyId);
    action.context = { ...scene, recentDialogue: necessary };
    history.push(...recentDialogue.filter(item => !necessary.includes(item)));
  }
  if (tool.name === 'qq_confirm') return { action: { ...action, draft: draft?.args ?? null }, history, target: () => draft?.revision ?? '' };
  const preview = tool.tags.includes('read') ? readReview?.(tool.name, args) : undefined;
  if (preview) return { action: { ...action, read: preview.read }, history, target: () => readReview!(tool.name, args)?.revision ?? '' };
  if (tool.name === 'grep_files') {
    const text = grepFileText(options.memory, args);
    action.read = { chars: text.length, lines: text ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0 };
    return { action, history, target: () => hash(grepFileText(options.memory, args)) };
  }
  const paths = [args.path, args.from, args.to].filter((value): value is string => typeof value === 'string');
  if (!['read_file', 'write_file', 'edit_file', 'append_file', 'delete_file', 'move_file', 'update_state', 'save_blob'].includes(tool.name)) {
    if (tool.tags.includes('read')) action.read = { chars: null, lines: null };
    return { action, history, target: () => '' };
  }
  if (tool.name === 'read_file' && String(args.path ?? '').startsWith('log:')) {
    const handle = String(args.path), blob = core?.blob(handle);
    return { action: { ...action, read: { binary: true, chars: 0, lines: 0, bytes: blob?.bytes.byteLength ?? null,
      missing: !blob } }, history, target: () => handle };
  }
  const binaryRead = tool.name === 'read_file' && isBlobRead(options.memory, String(args.path ?? ''));
  let selected = tool.name === 'update_state' ? [STATE_PATH] : paths;
  if (tool.name === 'save_blob') {
    try { selected = [options.memory.blobs.resolvePath(String(args.path ?? '').trim())]; }
    catch { return { action, history, target: () => 'invalid path' }; }
    action.destination = selected[0];
  }
  const movePairs = () => {
    const from = options.memory.normalize(String(args.from ?? '')).replaceAll('\\', '/'), to = options.memory.normalize(String(args.to ?? '')).replaceAll('\\', '/');
    if (tool.name !== 'move_file') return [];
    const lines = integer(args.offset) !== undefined || integer(args.limit) !== undefined;
    const directory = !lines && options.memory.isDir(from);
    const sources = directory ? options.memory.walkFiles(from) : [from];
    return sources.map(source => ({ from: source, to: directory ? posix.join(to, posix.relative(from, source))
      : !lines && (to.endsWith('/') || options.memory.isDir(to)) ? posix.join(to, posix.basename(from)) : to }));
  };
  const pairs = movePairs();
  if (tool.name === 'move_file') {
    selected = [...new Set([...selected, ...pairs.flatMap(pair => [pair.from, pair.to])])];
    action.move = { mode: integer(args.offset) !== undefined || integer(args.limit) !== undefined ? 'cut_lines_append'
      : options.memory.isDir(String(args.from ?? '')) ? 'move_directory' : 'move_file', pairs };
  }
  const current = (): Record<string, FileSnapshot> => Object.fromEntries(selected.map(path => {
    try {
      const absolute = options.memory.insideWorkspace(path);
      if (statSync(absolute).isDirectory()) return [path, { kind: 'directory' }];
      const bytes = readFileSync(absolute);
      return [path, { kind: 'file', revision: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.byteLength,
        ...(!binaryRead && tool.name !== 'save_blob' ? { text: decodeText(bytes) } : {}) }];
    } catch (error) { return [path, { kind: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unavailable' }]; }
  }));
  const before = current();
  const first = Object.values(before)[0];
  const original = first?.kind === 'file' ? first.text ?? '' : '';
  if (tool.name === 'read_file') {
    const virtual = options.readOverride(String(args.path ?? ''), role);
    if (virtual === null && binaryRead) return { action: { ...action, read: { binary: true, chars: 0, lines: 0,
      bytes: first?.kind === 'file' ? first.bytes : null } }, history, target: () => hash(current()) };
    const text = virtual ?? original;
    const view = fileReadView(String(args.path ?? ''), text, virtual !== null ? {} : args, virtual !== null ? Infinity : options.wholeReadFallbackChars?.() ?? Infinity);
    action.read = { offset: integer(args.offset) ?? null, limit: integer(args.limit) ?? null,
      lines: Math.max(0, view.end - view.start + 1), chars: view.body.length, full: view.full,
      missing: virtual === null && first?.kind === 'missing' };
  } else if (tool.name === 'move_file' && (integer(args.offset) !== undefined || integer(args.limit) !== undefined)) {
    const pair = pairs[0];
    const source = pair && before[pair.from], dest = pair && before[pair.to];
    if (source?.kind === 'file') {
      const sourceText = source.text ?? '', destination = dest?.kind === 'file' ? dest.text ?? '' : '';
      const view = fileReadView(pair.from, sourceText, args, Infinity);
      if (!view.total || view.start > view.total) {
        action.invalid = !view.total ? 'source is empty' : 'line range is outside the source';
        return { action, history, target: () => hash(current()) };
      }
      const lines = sourceText.split('\n');
      const moved = view.body + '\n';
      action.change = { from: pair.from, to: pair.to, moved: view.body,
        sourceAfter: [...lines.slice(0, view.start - 1), ...lines.slice(view.end)].join('\n'),
        destinationAfter: destination + (destination && !destination.endsWith('\n') ? '\n' : '') + moved,
        startLine: view.start, endLine: view.end };
    }
  } else if (tool.name === 'edit_file') {
    const old = String(args.old_string ?? ''), next = String(args.new_string ?? '');
    let start = 0, end = 0;
    while (start < Math.min(old.length, next.length) && old[start] === next[start]) start++;
    while (end < Math.min(old.length, next.length) - start && old[old.length - end - 1] === next[next.length - end - 1]) end++;
    const at = Math.max(0, original.indexOf(old)) + start, removed = old.slice(start, old.length - end);
    const paragraphStart = original.lastIndexOf('\n\n', Math.max(0, at - 1));
    const paragraphEnd = original.indexOf('\n\n', at + removed.length);
    action.change = { before: removed, after: next.slice(start, next.length - end),
      context: original.slice(Math.max(paragraphStart < 0 ? 0 : paragraphStart + 2, at - 800),
        Math.min(paragraphEnd < 0 ? original.length : paragraphEnd, at + removed.length + 800)) };
  } else if (tool.name === 'append_file') action.previousTail = original.slice(-240);
  else if (tool.name === 'save_blob') action.previousBytes = first?.kind === 'file' ? first.bytes : null;
  else action.before = Object.fromEntries(Object.entries(before).map(([path, file]) => [path, file.kind === 'file' ? file.text : file.kind === 'missing' ? null : { kind: file.kind }]));
  return { action, history, target: () => hash([movePairs(), Object.entries(current()).map(([path, file]) => [path, file.kind, file.kind === 'file' ? file.revision : null])]) };
}
