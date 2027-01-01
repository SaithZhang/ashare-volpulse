// 仅用于本机个人版。首次准备固定启动程序，日常只替换签名归档。
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createPackage, extractFile, statFile, uncache } from '@electron/asar';

import { appId, appName, productName, runtime, entry, frameworkUUID, payloadIdFor, checkManifest, replaceVerified } from './mac-payload.mts';

if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('仅支持 Apple Silicon');
const mode = process.argv[2];
if (![undefined, '--host', '--install', '--verify'].includes(mode) ||
    process.argv.length !== (mode === '--verify' ? 4 : mode ? 3 : 2)) {
  throw new Error('仅支持 --host、--install 或 --verify <归档>');
}
const out = resolve('release/mac-local');
const login = join(homedir(), 'Library/Keychains/login.keychain-db');
const identities = execFileSync('/usr/bin/security', ['find-identity', '-p', 'codesigning', login],
  { encoding: 'utf8' });
const fingerprints = new Set([...identities.matchAll(/([0-9A-F]{40}) "VolPulse Local Code Signing"/g)]
  .map(match => match[1]));
if (fingerprints.size !== 1) throw new Error('需要唯一的 VolPulse Local Code Signing 签名身份');
const [fingerprint] = fingerprints;
const electron = JSON.parse(readFileSync('node_modules/electron/package.json', 'utf8')).version;
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const { name, version } = pkg;
const requirement = id => `identifier "${id}" and certificate leaf = H"${fingerprint}"`;
if (name !== appName || pkg.devDependencies.electron !== electron ||
    readFileSync('node_modules/electron/dist/version', 'utf8').trim() !== electron) {
  throw new Error('本地 Electron 与工程声明不匹配');
}
const sign = (...args) => {
  try { execFileSync('/usr/bin/codesign', args, { stdio: 'pipe' }); }
  catch { throw new Error('签名或精确身份验证失败'); }
};
const identity = ['--keychain', login, '--sign', fingerprint, '--timestamp=none'];
function verifyHost(host) {
  sign('--verify', '--deep', '--strict', '-R=' + requirement(appId), host);
  const contents = join(host, 'Contents');
  const framework = join(contents, 'Frameworks/Electron Framework.framework');
  const plist = path => JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path]));
  const info = plist(join(contents, 'Info.plist'));
  const fw = plist(join(framework, 'Resources/Info.plist'));
  const binary = join(framework, 'Electron Framework');
  const versionOnDisk = info.CFBundleShortVersionString;
  const id = payloadIdFor(versionOnDisk, version, electron, process.arch);
  const arch = path => execFileSync('/usr/bin/lipo', ['-archs', path], { encoding: 'utf8' }).trim();
  const uuid = execFileSync('/usr/bin/dwarfdump', ['--uuid', binary], { encoding: 'utf8' }).split(' ')[1];
  if (info.CFBundleIdentifier !== appId || info.CFBundleVersion !== versionOnDisk ||
      info.CFBundleExecutable !== productName || arch(join(contents, 'MacOS', productName)) !== 'arm64' ||
      fw.CFBundleIdentifier !== 'com.github.Electron.framework' || fw.CFBundleVersion !== runtime ||
      arch(binary) !== 'arm64' || uuid !== frameworkUUID) throw new Error('宿主或 Electron 框架不匹配');
  const archive = join(contents, 'Resources/app.asar');
  uncache(archive);
  const metadata = JSON.parse(packed(archive, 'package.json'));
  if (metadata.name !== appName || metadata.version !== versionOnDisk || metadata.main !== entry ||
      metadata.localRequirement !== requirement(id) || !packed(archive, entry).equals(readFileSync(entry))) {
    throw new Error('固定入口或签名要求不匹配');
  }
  return id;
}

function packed(archive, path) {
  const stat = statFile(archive, path, false);
  if (stat.unpacked || stat.link || !stat.size) throw new Error('必须是归档内的普通文件');
  return extractFile(archive, path);
}

function verifyPayload(path, id) {
  const f = lstatSync(path);
  if (!f.isFile() || f.uid !== process.getuid() || (f.mode & 0o022)) throw new Error('归档权限错误');
  sign('--verify', '--strict', '-R=' + requirement(id), path);
  uncache(path);
  checkManifest(packed(path, 'main/payload-version.json').toString(), version);
  packed(path, 'main/index.js');
}

const installed = join('/Applications', productName + '.app');
let host = installed;

if (mode === '--host') {
  const localRequirement = requirement(payloadIdFor(version, version, electron, process.arch));
  mkdirSync(out, { recursive: true });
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
  host = join(out, 'mac-arm64', productName + '.app');
  sign('--force', '--deep', ...identity, host);
}

const payloadId = verifyHost(host);
if (mode === '--verify') {
  verifyPayload(resolve(process.argv[3]), payloadId);
  console.log('宿主、载荷签名及业务版本验证通过', version);
  process.exit(0);
}
mkdirSync(out, { recursive: true });
checkManifest(readFileSync('out/main/payload-version.json', 'utf8'), version);
const staged = join(out, 'next.asar');
await replaceVerified(staged, async file => {
  await createPackage(resolve('out'), file);
  sign('--force', ...identity, '--identifier', payloadId, file);
}, file => verifyPayload(file, payloadId));
if (mode === '--install') {
  const dir = join(homedir(), 'Library/Application Support', name, 'local-build');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  await replaceVerified(join(dir, 'current.asar'), file => {
    execFileSync('/usr/bin/ditto', [staged, file]);
  }, file => verifyPayload(file, verifyHost(installed)));
  console.log('签名更新已安装，重启看板后生效。');
} else {
  console.log('本地归档已签名，尚未安装。', staged);
}
