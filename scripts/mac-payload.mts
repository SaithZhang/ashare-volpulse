import { chmodSync, lstatSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

// 只允许本次核验过的固定入口及运行时组合。宿主协议版本和业务版本分别校验。
export const appId = 'com.asharevolpulse.app';
export const productName = 'A股能量看板';
export const appName = 'ashare-volpulse';
export const entry = 'scripts/mac-local-entry.cjs';
export const runtime = '45.4.1';
export const frameworkUUID = '4C4C4414-5555-3144-A1BA-7791ABFE15D7';

export function payloadIdFor(hostVersion: string, version: string, electron: string, arch: string) {
  if (arch !== 'arm64' || electron !== runtime || version !== '0.5.2' ||
      (hostVersion !== '0.4.0' && hostVersion !== version)) {
    throw new Error('未验证的宿主、业务版本或 Electron 组合');
  }
  return appId + '.local.' + runtime + '.' + hostVersion;
}

export function checkManifest(data: string, version: string) {
  const m = JSON.parse(data);
  if (m.name !== appName || m.version !== version || m.electron !== runtime ||
      m.arch !== 'arm64' || m.platform !== 'darwin') throw new Error('归档业务版本或构建环境不匹配');
}

// 同一文件系统内先验证后替换。已有只读文件或符号链接均不会被打开写入。
export async function replaceVerified(target: string, prepare: (path: string) => Promise<void> | void,
  verify: (path: string) => void) {
  const dir = dirname(target);
  const parent = lstatSync(dir);
  if (!parent.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o022)) {
    throw new Error('暂存目录权限错误');
  }
  const temp = mkdtempSync(join(dir, '.payload-'));
  try {
    const file = join(temp, 'payload.asar');
    await prepare(file);
    if (!lstatSync(file).isFile()) throw new Error('暂存文件无效');
    chmodSync(file, 0o400);
    verify(file);
    renameSync(file, target);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
