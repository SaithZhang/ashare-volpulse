// 仅用于本机个人版。首次准备固定启动程序，日常只替换签名归档。
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createPackage, extractFile } from '@electron/asar';

if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('仅支持 Apple Silicon');
const mode = process.argv[2];
if (![undefined, '--host', '--install'].includes(mode)) throw new Error('仅支持 --host 或 --install');
const productName = 'A股能量看板';
const appId = 'com.asharevolpulse.app';
const out = resolve('release/mac-local');
const login = join(homedir(), 'Library/Keychains/login.keychain-db');
const identities = execFileSync('/usr/bin/security', ['find-identity', '-p', 'codesigning', login],
  { encoding: 'utf8' });
const fingerprints = new Set([...identities.matchAll(/([0-9A-F]{40}) "VolPulse Local Code Signing"/g)]
  .map(match => match[1]));
if (fingerprints.size !== 1) throw new Error('需要唯一的 VolPulse Local Code Signing 签名身份');
const [fingerprint] = fingerprints;
const electron = JSON.parse(readFileSync('node_modules/electron/package.json', 'utf8')).version;
const { name, version } = JSON.parse(readFileSync('package.json', 'utf8'));
const requirement = id => `identifier "${id}" and certificate leaf = H"${fingerprint}"`;
const payloadId = `${appId}.local.${electron}.${version}`;
const localRequirement = requirement(payloadId);
const sign = (...args) => execFileSync('/usr/bin/codesign', args, { stdio: 'inherit' });
const identity = ['--keychain', login, '--sign', fingerprint, '--timestamp=none'];
mkdirSync(out, { recursive: true });

if (mode === '--host') {
  const config = join(out, 'host.json');
  writeFileSync(config, JSON.stringify({
    appId, productName, directories: { output: out }, npmRebuild: false,
    files: ['scripts/mac-local-entry.cjs', '!node_modules/**/*'],
    extraMetadata: { main: 'scripts/mac-local-entry.cjs', localRequirement },
    mac: { identity: null, icon: 'assets/icons/icon.icns', category: 'public.app-category.finance' },
    electronLanguages: ['zh-CN', 'en-US'], electronDist: resolve('node_modules/electron/dist'),
  }));
  execFileSync(process.execPath, ['node_modules/electron-builder/cli.js', '--config', config,
    '--mac', 'dir', '--arm64', '--publish', 'never'], { stdio: 'inherit' });
  const host = join(out, 'mac-arm64', productName + '.app');
  sign('--force', '--deep', ...identity, host);
  sign('--verify', '--deep', '--strict', '-R=' + requirement(appId), host);
}

const staged = join(out, 'next.asar');
await createPackage(resolve('out'), staged);
sign('--force', ...identity, '--identifier', payloadId, staged);
sign('--verify', '--strict', '-R=' + localRequirement, staged);
if (mode === '--install') {
  const host = join('/Applications', productName + '.app');
  sign('--verify', '--deep', '--strict', '-R=' + requirement(appId), host);
  const metadata = extractFile(join(host, 'Contents/Resources/app.asar'), 'package.json');
  if (JSON.parse(metadata).localRequirement !== localRequirement) {
    throw new Error('启动程序与本次版本不匹配，请先核对 Electron 和应用版本');
  }
  const dir = join(homedir(), 'Library/Application Support', name, 'local-build');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const next = join(dir, 'next.asar');
  execFileSync('/usr/bin/ditto', [staged, next]);
  chmodSync(next, 0o400);
  sign('--verify', '--strict', '-R=' + localRequirement, next);
  renameSync(next, join(dir, 'current.asar'));
  console.log('签名更新已安装，重启看板后生效。');
} else {
  console.log('本地归档已签名，尚未安装。', staged);
}
