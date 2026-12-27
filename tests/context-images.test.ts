import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { expect, it } from 'vitest';
import { Core } from 'cortico/core/core.ts';
import { SessionLog } from 'cortico/core/session.ts';
import type { WorldHost } from 'cortico/core/types.ts';
import { nullLogger } from 'cortico/core/util.ts';
import { FakeLLM, makeFakeIO, toolReply } from '../../Cortico/tests/core/helpers.ts';
import { composeDefaults } from '../index.ts';
import { imagePreview, originalImages } from '../persona/context-images.ts';
import { ContinuityPersona } from '../persona/index.ts';

const picture = () => sharp({ create: { width: 1800, height: 900, channels: 4, background: '#2478ad88' } })
  .png({ compressionLevel: 0 }).toBuffer();

it('bounds previews, preserves alpha and skips small images or disabled compression', async () => {
  const bytes = await picture();
  const preview = (await imagePreview(bytes, 82))!;
  expect(preview.length).toBeLessThan(bytes.length);
  expect(await sharp(preview).metadata()).toMatchObject({ format: 'webp', width: 1600, height: 800, hasAlpha: true });
  expect(await imagePreview(preview, 82)).toBeNull();
  expect(await imagePreview(bytes, 0)).toBeNull();
});

it('pins the first event and tool previews in the session while keeping the originals accessible', async () => {
  const root = mkdtempSync(join(tmpdir(), 'continuity-image-'));
  const dataDir = join(root, 'data');
  const bytes = await picture();
  const image = { bytes, mime: 'image/png', fallbackText: 'chart' };
  const cfg = composeDefaults();
  cfg.providers = { fixture: { kind: 'openai-responses-compat', baseUrl: 'https://model.test', spec: { model: 'fake', thinking: false } } };
  cfg.activeProvider = 'fixture';
  cfg.batching.quietGapMs = 0;
  writeFileSync(join(root, 'config.json'), '{}');
  const worlds = [makeFakeIO('charts', [{ name: 'chart_read', description: 'Read a chart.', tags: ['read'], parameters: {},
    handler: async () => ({ text: 'chart', blobs: [image] }) }])];
  let host!: WorldHost;
  worlds[0].start = async h => { host = h; };
  const deliver = () => host.pushEvent({ type: 'charts.chart', source: 'charts', text: 'Chart', ts: new Date().toISOString(), blobs: [image] }, { trigger: 'flush' });
  const persona = new ContinuityPersona({ cfg, memoryDir: join(root, 'memory'), deploymentDir: root, dataDir, worlds });
  const llm = new FakeLLM();
  const core = new Core({ config: cfg, rootDir: root, memoryDir: persona.memoryDir, dataDir, secret: () => '' }, { persona, worlds, llm });
  persona.setSubagentsRuntime(core);
  const idle = async (calls: number) => {
    const stop = Date.now() + 5000;
    while (llm.calls.length < calls || core.loop.getStatus().phase.state !== 'idle') {
      if (Date.now() > stop) throw new Error('Core did not finish');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  try {
    expect(persona.configState('general').values).toMatchObject({ 'context.imageQuality': 82 });
    const end = toolReply([{ name: 'end_turn' }]);
    llm.script(end);
    await core.start();
    await idle(1);
    const original = core.internBlobs([image])![0];
    llm.script(toolReply([{ name: 'chart_read' }]), toolReply([{ name: 'read_file', args: { path: original.handle } }]),
      toolReply([{ name: 'read_file', args: { path: original.handle, original_image: true } }]), end);
    const { cursor } = await deliver();
    await idle(5);
    const refs = core.session.records.flatMap(r => r.context.blobs ?? []);
    expect(refs.map(x => x.mime)).toEqual(['image/webp', 'image/webp', 'image/webp', 'image/png']);
    expect(refs[1].fallbackText).toContain(original.handle);
    expect(new Set(refs.slice(0, 3).map(x => x.handle)).size).toBe(1);
    expect(core.store.get(cursor)?.blobs?.[0].handle).toBe(original.handle);
    expect(refs[3].handle).toBe(original.handle);
    expect(bytes.equals(core.resolveBlob(original.handle)!.bytes)).toBe(true);
    const pinned = core.resolveBlob(refs[0].handle)!.bytes;
    await persona.configInvoke('general', 'save', ['context.imageQuality', 0]);
    llm.script(end);
    await deliver();
    await idle(6);
    const restored = new SessionLog(dataDir, 'session-main.jsonl');
    restored.load();
    const after = restored.records.flatMap(r => r.context.blobs ?? []);
    expect(after.slice(0, 4)).toEqual(refs);
    expect(after[4].handle).toBe(original.handle);
    expect(Buffer.from(pinned).equals(core.resolveBlob(after[0].handle)!.bytes)).toBe(true);
    expect(readdirSync(join(dataDir, 'media'))).toEqual([original.handle.slice(4)]);
    expect(originalImages([...restored.records]).flatMap(r => r.context.blobs ?? []).every(r => r.handle === original.handle)).toBe(true);
    const fresh = new ContinuityPersona({ cfg, memoryDir: persona.memoryDir, deploymentDir: root, dataDir, worlds });
    const cold = new Core({ config: cfg, rootDir: root, memoryDir: fresh.memoryDir, dataDir, secret: () => '' },
      { persona: fresh, worlds, llm: new FakeLLM() });
    fresh.setSubagentsRuntime(cold);
    try {
      cold.session.load();
      expect(cold.resolveBlob(refs[0].handle)).toBeNull();
      fresh.onOpening({ reason: 'restarted' });
      await fresh.onDelivery({ events: [] });
      expect(Buffer.from(pinned).equals(cold.resolveBlob(refs[0].handle)!.bytes)).toBe(true);
      cold.session.reset([]);
      expect(cold.resolveBlob(refs[0].handle)).toBeNull();
      expect(bytes.equals(cold.resolveBlob(original.handle)!.bytes)).toBe(true);
    } finally { await cold.stop(); await fresh.dispose(); }
    await expect(persona.configInvoke('general', 'save', ['context.imageQuality', 101])).rejects.toThrow();
    const tool = persona.declareSessions().find(s => s.id === 'main')!.tools().find(t => t.name === 'read_file')!;
    cfg.context.imageQuality = 82;
    const broken = core.internBlobs([{ ...image, bytes: Buffer.alloc(100000) }])![0];
    expect(await tool.handler({ path: broken.handle }, { role: 'main', log: nullLogger() })).toMatchObject({ blobs: [{ handle: broken.handle }] });
  } finally {
    await core.stop();
    await persona.dispose();
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);
