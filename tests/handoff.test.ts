import { expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { functionCall, functionResult, message } from 'cortico/protocol/open-responses/context.ts';
import { CoreState } from 'cortico/core/state.ts';
import { FakeLLM, makeCfg, makeFakeHarnessApi, toolReply } from '../../Cortico/tests/core/helpers.ts';
import definition from '../index.ts';
import { ContinuityPersona } from '../persona/index.ts';

it.each(['[sent #reply]', '[draft discarded]', '[send failed]'])(
  'retains the pressure-crossing batch question, reply and actual receipt: %s', async (receipt) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const dir = mkdtempSync(join(tmpdir(), 'continuity-handoff-batch-'));
    try {
      const cfg = definition.defaults();
      Object.assign(cfg.context, { maxTokens: 10000, softRatio: 0.8, keepRatio: 0.8 });
      cfg.dream.maxRetries = 0;
      const persona = new ContinuityPersona({ memoryDir: dir, cfg, worlds: [] });
      const external: string[] = [];
      let estTokens = 0;
      let handoffs = 0;
      persona.attach(makeFakeHarnessApi({
        injectExternal: text => { external.push(text); },
        toolsTagged: tag => new Set(tag === 'speak' ? ['qq_draft', 'qq_confirm'] : []),
        sessionInfo: id => ({ id, running: 0, snapshot: null, estTokens, hardTokens: null, openingTokens: null }),
        requestContextHandoff: () => { handoffs++; return true; },
      }));
      const at = (seconds: number) => new Date(Date.UTC(2026, 9, 14, 11, 22, seconds));
      const deliver = async (seconds: number) => {
        vi.setSystemTime(at(seconds));
        await persona.onDelivery({ events: [] });
      };
      await deliver(-60);
      persona.onBatchEnd();
      await deliver(0);
      await deliver(7);
      estTokens = 9000;
      vi.setSystemTime(at(11));
      persona.onBatchEnd();
      await deliver(12);
      vi.setSystemTime(at(19));
      persona.onBatchEnd();
      expect(handoffs).toBe(1);
      const snapshot = [
        message('user', 'An older topic.', { ts: at(-60).toISOString() }),
        functionCall('old', 'qq_draft', '{"text":"old reply"}', { ts: at(-59).toISOString() }),
        functionResult('old', '[draft staged]'),
        message('user', 'When can we talk?', { ts: at(0).toISOString(), blobs: [{ handle: 'log:12345678.webp', mime: 'image/webp', fallbackText: 'chart' }] }),
        functionCall('draft', 'qq_draft', '{"text":"This evening."}', { ts: at(7).toISOString() }),
        functionResult('draft', '[draft staged]'),
        functionCall('confirm', 'qq_confirm', '{"decision":"send"}', { ts: at(9).toISOString() }),
        functionResult('confirm', receipt),
      ];
      const before = structuredClone(snapshot);
      expect((await persona.onHandoff(snapshot, { hardTokens: null })).tail).toEqual([]);
      const recent = external.at(-1)!;
      expect(recent).toContain('最近的一段');
      expect(recent).toContain('When can we talk?');
      expect(recent).toContain('This evening.');
      expect(recent).toContain(receipt);
      expect(external.join('\n')).not.toContain('old reply');
      expect(snapshot).toEqual(before);
      persona.dream.stop();
    } finally {
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it('resets the pressure warning and split point when the session is cleared', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'continuity-handoff-cleared-'));
  try {
    const cfg = definition.defaults();
    Object.assign(cfg.context, { maxTokens: 10000, softRatio: 0.8 });
    cfg.dream.maxRetries = 0;
    const persona = new ContinuityPersona({ memoryDir: dir, cfg, worlds: [] });
    const notices: string[] = [];
    let handoffs = 0;
    persona.attach(makeFakeHarnessApi({
      injectInternal: (text, kind) => { if (kind === 'notice') notices.push(text); },
      sessionInfo: id => ({ id, running: 0, snapshot: null, estTokens: 9000, hardTokens: null, openingTokens: null }),
      requestContextHandoff: () => { handoffs++; return true; },
    }));
    const state = persona as unknown as { pressureSplitAt: number | null };
    await persona.onDelivery({ events: [] });
    persona.onBatchEnd();
    expect(notices.filter(text => text.includes('交接快来了'))).toHaveLength(1);
    expect(state.pressureSplitAt).not.toBeNull();
    persona.onOpening({ reason: 'cleared' });
    expect(state.pressureSplitAt).toBeNull();
    await persona.onDelivery({ events: [] });
    persona.onBatchEnd();
    expect(handoffs).toBe(0);
    expect(notices.filter(text => text.includes('交接快来了'))).toHaveLength(2);
    persona.dream.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


it('uses the exact preceding archive after restart and omits the hint in a fresh window', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const dir = mkdtempSync(join(tmpdir(), 'continuity-dream-source-'));
  const llm = new FakeLLM();
  llm.fallback = () => toolReply([{ name: 'surface', args: { status: 'complete', processedMaterials: 'all', pendingTasks: [], text: '' } }]);
  const delivered: string[] = [];
  function start() {
    const state = new CoreState(dir);
    state.load();
    const persona = new ContinuityPersona({ memoryDir: join(dir, 'memory'), cfg: makeCfg(), worlds: [] });
    persona.attach(makeFakeHarnessApi({ llm, personaState: () => state.data.persona,
      savePersonaState: () => state.save(), injectExternal: text => { delivered.push(text); } }));
    return persona;
  }
  let persona = start();
  try {
    vi.setSystemTime(new Date('2026-01-01T12:00:00Z'));
    await persona.onHandoff([message('user', 'first episode')], { hardTokens: null });
    await vi.waitFor(() => expect(persona.dream.getStatus().dreaming).toBe(false));
    expect(llm.calls.at(-1)!.messages.at(-1)!.content).not.toContain('handoffs/');
    const [archive] = readdirSync(join(persona.memoryDir, 'handoffs'));
    const text = delivered.at(-1)!;
    const frame = functionResult('events', text, { frame: { events: [
      { cursor: 1, ts: new Date().toISOString(), type: 'handoff-note', source: 'persona', start: 0, chars: text.length },
    ] } });
    await persona.dispose();
    persona = start();
    persona.onOpening({ reason: 'restarted' });
    vi.setSystemTime(new Date('2026-01-01T12:10:00Z'));
    await persona.onHandoff([functionCall('events', 'external_event_frame', '{}'), frame, message('user', 'next episode')], { hardTokens: null });
    await vi.waitFor(() => expect(persona.dream.getStatus().dreaming).toBe(false));
    expect(llm.calls.at(-1)!.messages.at(-1)!.content).toContain('handoffs/' + archive);

    persona.onOpening({ reason: 'cleared' });
    vi.setSystemTime(new Date('2026-01-01T12:20:00Z'));
    await persona.onHandoff([message('user', 'fresh episode')], { hardTokens: null });
    await vi.waitFor(() => expect(persona.dream.getStatus().dreaming).toBe(false));
    expect(llm.calls.at(-1)!.messages.at(-1)!.content).not.toContain('handoffs/');
  } finally {
    await persona.dispose();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
});
