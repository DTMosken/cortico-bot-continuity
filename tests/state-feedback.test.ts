import { expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { functionCall, functionResult, message } from 'cortico/protocol/open-responses/context.ts';
import { nullLogger } from 'cortico/core/util.ts';
import { FakeLLM, textReply, makeFakeHarnessApi } from '../../Cortico/tests/core/helpers.ts';
import { composeDefaults } from '../index.ts';
import { Dream } from '../persona/subconscious/index.ts';
import { DreamMaterials, prepareDreamInput, reviewSignals } from '../persona/subconscious/materials.ts';
import { checkedSources, checkWithReader, replayRow } from './migration-check-fixture.ts';
import { trimMigrationReadFallback } from '../persona/state-migration/context.ts';
import { runWorker } from '../persona/subagents/runtime.ts';
import { SessionTracker } from 'cortico/core/sessions.ts';

it('continues a read-heavy worker without discarding original telemetry, the current draft or the latest evidence', async () => {
  const oldBody = 'old history '.repeat(6000);
  const records = [message('system', 'Keep source obligations.'), functionCall('empty', 'read_file', '{"query":"missing"}'), functionResult('empty', 'No matches.'),
    functionCall('old', 'read_file', '{"id":"earlier"}'), functionResult('old', oldBody),
    functionCall('draft', 'write_file', '{"path":"work/STATE.md","content":"preserved finding"}'), functionResult('draft', '[draft saved]'),
    functionCall('recent', 'read_file', '{"id":"recent"}'), functionResult('recent', 'Relevant recent evidence.')];
  const llm = new FakeLLM(); llm.script(textReply('Finished reading.'));
  const result = await runWorker({ core: { sessions: new SessionTracker('UTC'), internBlobs: () => [] }, llm, spec: { model: 'fixture', thinking: false },
    messages: records, tools: [], contextTokens: 4000, signal: new AbortController().signal, label: 'fixture', log: nullLogger(),
    stopped: () => false, finished: () => false, progress() {}, onBeforeRequest: trimMigrationReadFallback });
  expect(result.reason).toBe('natural');
  expect(JSON.stringify(llm.calls[0].messages)).toContain('preserved finding'); expect(JSON.stringify(llm.calls[0].messages)).toContain('Relevant recent evidence.');
  expect(JSON.stringify(llm.calls[0].messages)).not.toContain(oldBody); expect(JSON.stringify(records)).toContain(oldBody);
  expect(JSON.stringify(llm.calls[0].messages)).toContain('No matches.');
});

it('keeps authoritative sources and relevant replay evidence without duplicating bulk history in source review', async () => {
  const sources = { 'state/STATE.md': 'Keep identifiers.' }, llm = new FakeLLM(); llm.script(textReply(checkedSources(sources, ['ids'])));
  const input = { spec: { model: 'fixture', thinking: false }, contextTokens: 10000, readChars: 100, sources,
    history: [{ id: 'older', text: 'unrelated-history '.repeat(20000) }], tools: [] };
  await checkWithReader(input, llm, new AbortController().signal, { text: '', constraints: [{ id: 'ids', instruction: 'Keep identifiers.', exceptions: '', scope: { sessions: ['main'], tags: ['write'] } }] },
    [], [replayRow({ id: 'recent', context: 'Relevant recent dialogue.', mismatch: true })]);
  const payload = JSON.parse(llm.calls[0].messages.at(-1)!.content as string);
  expect(payload.sources).toEqual(sources); expect(payload.historySources).toEqual([]);
  expect(payload.replays[0].context).toBe('Relevant recent dialogue.'); expect(JSON.stringify(payload)).not.toContain('unrelated-history');
});

const records = () => [message('user', 'Keep sensitive content out of shared notes.'),
  functionCall('write', 'write_file', '{"path":"note/shared.md","content":"restricted content"}'),
  functionResult('write', '[state review staged] write_file 已暂存，尚未执行。'),
  functionCall('override', 'state_review_resolve', '{"id":"pending","reason":"I think this is harmless."}'),
  functionResult('override', '[state review failed] target changed'),
  functionCall('normal', 'write_file', '{"path":"note/other.md","content":"a successful action also needs inspection"}'),
  functionResult('normal', '[written] note/other.md')];

it('counts old and new override attempts without counting historical cancellations', () => {
  const calls = [{ id: 'a', decision: 'proceed', reason: 'legacy' }, { id: 'b', decision: 'cancel', reason: 'drop' },
    { id: 'c', reason: 'current' }, { id: 'd', reason: ' ' }];
  expect(reviewSignals(calls.map(args => functionCall(args.id, 'state_review_resolve', JSON.stringify(args)))))
    .toEqual({ staged: 0, overrides: 2 });
});

it('restores review signals with raw reasons and successful actions without labeling overrides correct', () => {
  const dir = mkdtempSync(join(tmpdir(), 'review-materials-'));
  try {
    const store = new DreamMaterials(dir); store.add(records());
    const restored = new DreamMaterials(dir), item = restored.pending()[0];
    expect(reviewSignals(item.records)).toEqual({ staged: 1, overrides: 1 });
    const input = prepareDreamInput([item], { maxInputTokens: 10000, maxInputBytes: 100000,
      system: [], state: '', guide: '', reviewFeedback: true });
    expect(JSON.stringify(input.messages)).toContain('not confirmed misjudgments');
    const original = restored.read(item.id, 0, 12000);
    expect(original).toContain('I think this is harmless'); expect(original).toContain('target changed'); expect(original).toContain('successful action also needs inspection');
    expect(reviewSignals([functionCall('bad', 'state_review_resolve', 'invalid')])).toEqual({ staged: 0, overrides: 0 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it.each([true, false])('exposes review locations only when enabled (%s) and retains original actions', async enabled => {
  const dir = mkdtempSync(join(tmpdir(), 'dream-review-')); const log = nullLogger();
  try {
    let read = '';
    const core = makeFakeHarnessApi({ spawnFork: async fork => {
      const call = (name: string, args: Record<string, unknown>) => fork.tools!.find(tool => tool.name === name)!.handler(args, { role: 'dream', log });
      const page = JSON.parse(await call('dream_materials', {}) as string);
      if (enabled) expect(page.items[0].stateReview).toEqual({ staged: 1, overrides: 1 });
      else expect(page.items[0]).not.toHaveProperty('stateReview');
      read = await call('dream_read_material', { id: page.items[0].id, maxChars: 12000 }) as string;
      expect(JSON.stringify(fork.messages).includes('Independently inspect successful actions')).toBe(enabled);
      await call('surface', { status: 'complete', processedMaterials: 'all', pendingTasks: [], text: '' });
      return '';
    } });
    const cfg = composeDefaults(); cfg.cognition!.stateReview = { enabled };
    const dream = new Dream({ constitutionText: () => 'fixture constitution', cfg, core, fork: options => core.spawnFork(options), dataDir: dir, dreamTools: () => [], toolUsageText: () => '', log, onEmergence() {} });
    await dream.schedule(records());
    expect(read).toContain('restricted content'); expect(read).toContain('successful action also needs inspection');
    expect(dream.getStatus().pendingMaterials).toBe(0); dream.stop();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
