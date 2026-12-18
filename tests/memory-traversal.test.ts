import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GitWorkspaceMemory } from '../base/persona/memory.ts';
import { memoryVars } from '../persona/memory.ts';
import { MemoTiers } from '../persona/memoTiers.ts';

let ws: GitWorkspaceMemory;
beforeEach(() => {
  ws = new GitWorkspaceMemory({ memoryDir: fs.mkdtempSync(join(tmpdir(), 'memory-traversal-')) });
});
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  fs.rmSync(ws.memoryDir, { recursive: true, force: true });
});

/** Delete real entries at a fixed point in the scan, without racing a timer. */
function duringRead(dir: string, when: 'before' | 'after', change: () => void) {
  const read = fs.readdirSync;
  vi.spyOn(fs, 'readdirSync').mockImplementation((path, options) => {
    if (path === dir && when === 'before') change();
    const names = read(path, options);
    if (path === dir && when === 'after') change();
    return names;
  });
  syncBuiltinESMExports();
}

function prefix() {
  const memo = new MemoTiers(ws, { residentCap: 3, activeCap: 2 });
  return memoryVars(ws, memo, { now: new Date(), timezone: 'UTC' }, []);
}

it.each([
  ['external/qq/images', 'memory.images'],
  ['memo', 'memory.memoResident'],
  ['memo/active', 'memory.memoActive'],
] as const)('keeps the other prefix entries when a file disappears in %s', (dir, key) => {
  ws.writeFileAtomic(`${dir}/gone`, 'removed');
  ws.writeFileAtomic(`${dir}/kept`, 'retained');
  const folder = join(ws.memoryDir, dir);
  duringRead(folder, 'after', () => fs.unlinkSync(join(folder, 'gone')));
  const value = prefix()[key];
  expect(value).toContain('kept');
  expect(value).not.toContain('gone');
});

it.each(['walkFiles', 'listing'] as const)('%s skips a removed file during enumeration', method => {
  ws.writeFileAtomic('note/gone.md', 'removed');
  ws.writeFileAtomic('note/kept.md', 'retained');
  const folder = join(ws.memoryDir, 'note');
  duringRead(folder, 'after', () => fs.unlinkSync(join(folder, 'gone.md')));
  const result = ws[method]();
  expect(result).toContain('note/kept.md');
  expect(result).not.toContain('note/gone.md');
});

it.each(['walkFiles', 'listing'] as const)('%s tolerates a directory removed just before descent', method => {
  ws.ensureDirs(['gone']);
  ws.writeFileAtomic('kept.md', 'retained');
  const dir = join(ws.memoryDir, 'gone');
  duringRead(dir, 'before', () => fs.rmdirSync(dir));
  expect(ws[method]()).toContain('kept.md');
});

it('globFiles drops a file removed before sorting by modification time', () => {
  ws.writeFileAtomic('gone.md', 'removed');
  ws.writeFileAtomic('kept.md', 'retained');
  const walk = ws.walkFiles.bind(ws);
  vi.spyOn(ws, 'walkFiles').mockImplementation(dir => {
    const files = walk(dir);
    fs.unlinkSync(join(ws.memoryDir, 'gone.md'));
    return files;
  });
  expect(ws.globFiles('*.md')).toEqual(['kept.md']);
});

it('reports non-missing directory errors and explicit missing paths', () => {
  ws.writeFileAtomic('external/qq/images', 'file in place of directory');
  expect(prefix).toThrowError(expect.objectContaining({ code: 'ENOTDIR' }));
  expect(() => ws.walkFiles('missing')).toThrowError(expect.objectContaining({ code: 'ENOENT' }));
  expect(ws.listing('missing')).toBe('[not found] missing');
});
