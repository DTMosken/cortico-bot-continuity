import type { ToolOutcome } from 'cortico/core/types.ts';

export type QqSpeech = { source: 'qq' | 'qqbot' | 'qqbot-continuity' | 'astrbot'; mode: 'draft' | 'confirm' | 'send' | 'alreadySent' };
export const QQ_SPEECH: Record<string, Record<string, QqSpeech>> = {
  qq: { qq_draft: { source: 'qq', mode: 'draft' }, qq_confirm: { source: 'qq', mode: 'confirm' } },
  'qq-continuity': { qq_send: { source: 'qq', mode: 'send' } },
  qqbot: { qq_send: { source: 'qqbot', mode: 'send' }, qq_confirm_send: { source: 'qqbot', mode: 'alreadySent' } },
  'qqbot-continuity': {
    qqbot_continuity_send_message: { source: 'qqbot-continuity', mode: 'send' },
    qqbot_continuity_send_media: { source: 'qqbot-continuity', mode: 'send' },
    qqbot_continuity_stream_message: { source: 'qqbot-continuity', mode: 'send' },
  },
  astrbot: { astrbot_send_message: { source: 'astrbot', mode: 'send' } },
};

export function parseConversationAddress(raw: unknown): { kind: 'group' | 'private'; id: number } | null {
  if (typeof raw !== 'string') return null;
  const match = /^(group|private):(\d+)$/i.exec(raw.trim());
  if (!match) return null;
  return { kind: match[1].toLowerCase() === 'group' ? 'group' : 'private', id: Number(match[2]) };
}

export function officialConversation(appId: unknown, kind: unknown, id: unknown) {
  if (typeof appId !== 'string' || !appId || typeof id !== 'string' || !id) return;
  if (kind === 'c2c') return { kind: 'private', id: `${appId}:${id}` };
  if (kind === 'group' || kind === 'channel') return { kind, id: `${appId}:${id}` };
  if (kind === 'dms') return { kind: 'private', id: `${appId}:dms:${id}` };
}

export function officialScene(app: unknown, address: unknown): string | undefined {
  if (typeof address !== 'string') return;
  const match = /^(c2c|group|channel|dms):(\S+)$/.exec(address.trim());
  const conv = match && officialConversation(app, match[1], match[2]);
  if (conv) return `qqbot-continuity:${conv.kind}:${conv.id}`;
}

/** A display suffix is never an address. Only the World knows which sends succeeded. */
export function officialReceipt(result: string | ToolOutcome): { scene: string; count: number } | undefined {
  if (typeof result !== 'string' && 'qqbotReceipt' in result) {
    const receipt = result.qqbotReceipt;
    if (!receipt || typeof receipt !== 'object') return;
    const { appId, to, count } = receipt as Record<string, unknown>;
    const scene = officialScene(appId, to);
    return scene && typeof count === 'number' && Number.isSafeInteger(count) && count > 0 ? { scene, count } : undefined;
  }
  // Versions through 0.1.1 included the full address in each successful line.
  const lines = (typeof result === 'string' ? result : result.text).split('\n');
  const legacyScene = (line: string) => {
    const sent = /^\[sent(?: #\d+)? → ([\w-]+):((?:c2c|group|channel|dms):\S+) /.exec(line);
    return sent ? officialScene(sent[1], sent[2]) : undefined;
  };
  const scene = legacyScene(lines[0]);
  return scene ? { scene, count: lines.filter(line => legacyScene(line) === scene).length } : undefined;
}

export function sentReceipt(source: Exclude<QqSpeech['source'], 'qqbot-continuity'>, output: string): boolean {
  switch (source) {
    case 'qq': return /^\[sent(?: #[^ ]+)? → /u.test(output);
    case 'qqbot': return output.startsWith('已发送（编号 ') || output.startsWith('{"sent":true,');
    case 'astrbot': return /^已(?:发到|把图片发到|用语音发到|把语音和图片发到)/u.test(output);
  }
}
