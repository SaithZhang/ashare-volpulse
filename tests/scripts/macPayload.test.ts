import { afterEach, expect, it } from 'vitest';
import { lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkManifest, payloadIdFor, replaceVerified } from '../../scripts/mac-payload.mjs';

it('只允许已验证的两种宿主，并独立校验业务版本和构建环境', () => {
  for (const host of ['0.4.0', '0.5.2']) {
    expect(payloadIdFor(host, '0.5.2', '45.4.1', 'arm64')).toBe('com.asharevolpulse.app.local.45.4.1.' + host);
  }
  for (const [host, version, electron, arch] of [
    ['0.4.1', '0.5.2', '45.4.1', 'arm64'], ['0.4.0', '0.5.3', '45.4.1', 'arm64'],
    ['0.4.0', '0.5.2', '45.4.2', 'arm64'], ['0.4.0', '0.5.2', '45.4.1', 'x64'],
  ]) expect(() => payloadIdFor(host, version, electron, arch)).toThrow();
  const m = { name: 'ashare-volpulse', version: '0.5.2', electron: '45.4.1', arch: 'arm64', platform: 'darwin' };
  checkManifest(JSON.stringify(m), '0.5.2');
  for (const key of Object.keys(m)) expect(() => checkManifest(JSON.stringify({ ...m, [key]: '?' }), '0.5.2')).toThrow();
});

let dir: string | undefined;
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

it.skipIf(process.platform !== 'darwin')('连续替换只读包，失败保留上次成功结果，不跟随旧链接', async () => {
  dir = mkdtempSync(join(tmpdir(), 'mac-payload-'));
  const target = join(dir, 'current.asar'), sentinel = join(dir, 'sentinel');
  writeFileSync(sentinel, 'untouched');
  symlinkSync(sentinel, target);
  symlinkSync(sentinel, join(dir, 'next.asar'));
  for (const text of ['first', 'second']) {
    await replaceVerified(target, f => writeFileSync(f, text), f => {
      expect(lstatSync(f).mode & 0o777).toBe(0o400);
      expect(readFileSync(f, 'utf8')).toBe(text);
    });
  }
  await expect(replaceVerified(target, f => writeFileSync(f, 'invalid'), () => { throw Error('reject'); })).rejects.toThrow('reject');
  expect(readFileSync(target, 'utf8')).toBe('second');
  expect(readFileSync(sentinel, 'utf8')).toBe('untouched');
});
