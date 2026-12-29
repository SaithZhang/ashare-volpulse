// 个人 Mac 安装版的固定入口。只加载本机证书签过、与当前 Electron 匹配的完整归档。
const { app, dialog } = require('electron');
const { execFileSync } = require('node:child_process');
const { join } = require('node:path');
const fs = require('original-fs');
const { localRequirement } = require('../package.json');

const archive = join(app.getPath('userData'), 'local-build', 'current.asar');
try {
  const file = fs.lstatSync(archive);
  if (!file.isFile() || file.uid !== process.getuid() || (file.mode & 0o022) || !localRequirement) {
    throw new Error('无效的本地更新');
  }
  execFileSync('/usr/bin/codesign', ['--verify', '--strict', '-R=' + localRequirement, archive],
    { stdio: 'ignore', timeout: 10000 });
} catch {
  dialog.showErrorBox('看板未启动', '本机更新包缺失或签名验证失败。请重新部署个人 Mac 版。');
  app.exit(1);
  return;
}
require(join(archive, 'main', 'index.js'));
