import type { Core } from 'cortico/core/core.ts';
import { createHash } from 'node:crypto';
import { mimeOfHandle } from 'cortico/core/blobs.ts';
import type { BlobInput, BlobRef, EventEnvelope, ToolDef } from 'cortico/core/types.ts';
import type { ContextRecord } from 'cortico/protocol/open-responses/context.ts';

const PREFIX = 'mem:.continuity-preview/v1/';
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function recipe(handle: string) {
  if (!handle.startsWith(PREFIX)) return;
  const match = /^(\d{1,3})\/([a-f0-9]{64})\/([\w-]+)\.webp$/.exec(handle.slice(PREFIX.length));
  if (!match) return;
  const source = Buffer.from(match[3], 'base64url').toString();
  if (source.startsWith(PREFIX) || !/^(log|mem):/.test(source)) return;
  return { quality: Number(match[1]), hash: match[2], source };
}

/** Dream reads original attachments on demand, after the main session has released its previews. */
export function originalImages(snapshot: ContextRecord[]): ContextRecord[] {
  return snapshot.map(record => {
    if (!record.context.blobs?.some(ref => ref.handle.startsWith(PREFIX))) return record;
    const blobs = record.context.blobs.map(ref => {
      const original = recipe(ref.handle);
      return original ? { ...ref, handle: original.source, mime: mimeOfHandle(original.source) } : ref;
    });
    return { ...record, context: { ...record.context, blobs } };
  });
}

/** Each entry stores its chosen content-addressed image, including across restarts. */
export async function imagePreview(bytes: Uint8Array, quality: number): Promise<Buffer | null> {
  if (quality === 0 || bytes.byteLength < 64 * 1024) return null;
  const { default: sharp } = await import('sharp');
  const image = sharp(bytes, { limitInputPixels: 36_000_000 });
  const info = await image.metadata();
  if (!['png', 'jpeg', 'webp'].includes(info.format) || (info.pages ?? 1) > 1) return null;
  const preview = await image.autoOrient().resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality, effort: 3 }).toBuffer();
  return preview.length < bytes.byteLength ? preview : null;
}

export class ContextImages {
  private readonly originals = new Map<EventEnvelope, BlobRef[]>();
  private cache = new Map<string, Buffer>();
  private ready?: Promise<void>;

  constructor(private readonly runtime: () => Core | null, private readonly quality: () => number) {}

  get(handle: string) {
    if (!handle.startsWith(PREFIX)) return undefined;
    const bytes = this.cache.get(handle);
    return bytes ? { bytes, mime: 'image/webp' } : null;
  }

  restart(records: readonly ContextRecord[]): void {
    this.ready = this.rebuild(records);
  }

  private async rebuild(records: readonly ContextRecord[]): Promise<void> {
    const cache = this.cache;
    for (const record of records) for (const ref of record.context.blobs ?? []) {
      const spec = recipe(ref.handle);
      if (!spec || this.cache.has(ref.handle)) continue;
      try {
        const source = this.runtime()?.resolveBlob(spec.source);
        if (!source || digest(source.bytes) !== spec.hash) continue;
        const bytes = await imagePreview(source.bytes, spec.quality);
        if (bytes) cache.set(ref.handle, bytes);
      } catch {
        this.runtime()?.runlog.logger('persona').warn('无法恢复图片预览，保留附件文字说明');
      }
    }
  }

  reset(records: readonly ContextRecord[]): void {
    this.restore();
    if (!records.some(record => record.context.blobs?.some(ref => ref.handle.startsWith(PREFIX)))) this.cache = new Map();
  }

  private async preview(input: BlobInput | BlobRef, quality: number): Promise<BlobRef | null> {
    const host = this.runtime();
    if (!host || !quality || ('mime' in input && !input.mime.startsWith('image/'))) return null;
    try {
      const source = 'bytes' in input ? input : host.resolveBlob(input.handle);
      if (!source || !['image/png', 'image/jpeg', 'image/webp'].includes(source.mime)) return null;
      const original = 'handle' in input ? input.handle : host.internBlobs([input])![0].handle;
      const handle = PREFIX + quality + '/' + digest(source.bytes) + '/' + Buffer.from(original).toString('base64url') + '.webp';
      if (!this.cache.has(handle)) {
        const bytes = await imagePreview(source.bytes, quality);
        if (!bytes) return null;
        this.cache.set(handle, bytes);
      }
      return { handle, mime: 'image/webp', name: 'preview.webp', fallbackText: `${input.fallbackText} [preview, original: ${original}]` };
    } catch {
      host.runlog.logger('persona').warn('图片预览生成失败，沿用原图');
      return null;
    }
  }

  wrap(tools: ToolDef[]): ToolDef[] {
    return tools.map(tool => ({ ...tool, handler: async (args, ctx) => {
      const result = await tool.handler(args, ctx);
      if (typeof result === 'string' || !result.blobs?.length || (tool.name === 'read_file' && args.original_image === true)) return result;
      const quality = this.quality();
      const blobs: BlobInput[] = [];
      for (const input of result.blobs) blobs.push(await this.preview(input, quality) ?? input);
      return { ...result, blobs };
    } }));
  }

  async deliver(events: EventEnvelope[]): Promise<void> {
    await this.ready;
    const quality = this.quality();
    if (!quality) return;
    for (const event of events) {
      if (!event.blobs?.length) continue;
      const selected: BlobRef[] = [];
      for (const ref of event.blobs) selected.push(await this.preview(ref, quality) ?? ref);
      if (selected.some((ref, i) => ref !== event.blobs![i])) {
        // The archive and delivery share an envelope. Keep its original text and handles.
        this.originals.set(event, event.blobs);
        event.blobs = selected;
      }
    }
  }

  /** SessionLog has copied the references. Return the archive's envelope to its original state. */
  restore(record?: ContextRecord): void {
    if (record && !record.context.blobs?.length) return;
    for (const [event, originals] of this.originals) {
      if (record && !(event.origin === 'internal' ? record.item.type === 'message'
        : record.context.frame?.events.some(ref => ref.cursor === event.cursor))) continue;
      event.blobs = originals;
      this.originals.delete(event);
    }
  }
}
