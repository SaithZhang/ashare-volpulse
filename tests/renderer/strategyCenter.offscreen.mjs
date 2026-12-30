// node tests/renderer/strategyCenter.offscreen.mjs。仅加载渲染组件与模拟桥，临时目录随测试删除。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import electron from 'electron';

const root = mkdtempSync(fileURLToPath(new URL('./.preview-', import.meta.url)));
try {
  writeFileSync(join(root, 'index.html'), '<meta charset="utf-8"><div id="root"></div><script type="module" src="./fixture.jsx"></script>');
  writeFileSync(join(root, 'fixture.jsx'), `
    import { createRoot } from 'react-dom/client';
    import { DetailView } from '../../../src/renderer/src/detail/DetailView';
    import { DEFAULT_FUSION_STRATEGY_CONFIG } from '../../../src/core/fusionStrategyEngine';
    import { getShanghaiParts } from '../../../src/core/tradingClock';
    const shell = { activeDetailTab: 'strategy', detailVisible: true, detailFocusSeq: 1, settings: {}, cleanupPromptSeq: 0 };
    const state = { status: { tradeDate: getShanghaiParts(Date.now()).dateStr, mode: 'LIVE' }, marketTotal: {}, indices: [], watchlist: [] };
    const mocks = { getShellState: shell, getMarketState: state, getMonitorConfig: { fusionStrategy: DEFAULT_FUSION_STRATEGY_CONFIG },
      getWatchlist: [], getRecentAlerts: [] };
    const events = {}, writes = [];
    window.api = new Proxy({}, { get(_, name) {
      if (name.startsWith('on')) return cb => { events[name] = cb; return () => {}; };
      return async () => {
        if (['applyMainStrategy', 'updateMonitorConfig', 'setJournalEnabled'].includes(name)) writes.push(name);
        return mocks[name] ?? null;
      };
    }});
    createRoot(document.getElementById('root')).render(<DetailView/>);
    const button = text => [...document.querySelectorAll('button')].find(b => b.textContent.trim() === text);
    const wait = async (test, message) => {
      for (let i = 0; i < 100; i++) {
        if (test()) return;
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      throw Error(message);
    };
    const click = async text => { await wait(() => button(text), text); button(text).click(); };
    window.check = async () => {
      await click('策略配置');
      for (const cancel of [true, false]) {
        await click('参数设置 ›');
        await wait(() => document.querySelector('#settings-panel-thresholds'), '未打开设置');
        await click('A+#4249');
        await wait(() => button('确认主提醒变更'), '设置跳入未预览');
        if (cancel) {
          await click('取消');
          await wait(() => !button('确认主提醒变更'), '未取消预览');
        }
        events.onShellStateUpdated({ ...shell, detailVisible: false });
        await wait(() => !document.querySelector('.sc'), '未卸载配置');
        events.onShellStateUpdated(shell);
        await wait(() => document.querySelector('.sc'), '未重新载入配置');
        if (button('确认主提醒变更') || writes.length) throw Error('旧建议重现或发生意外写入');
      }
    };
  `);
  await build({ root, base: './', configFile: false, plugins: [react()], logLevel: 'error' });
  writeFileSync(join(root, 'check.cjs'), `
    const { app, BrowserWindow } = require('electron');
    app.disableHardwareAcceleration();
    app.whenReady().then(async () => {
      const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true, sandbox: true, nodeIntegration: false } });
      await win.loadFile(__dirname + '/dist/index.html');
      await win.webContents.executeJavaScript('window.check()');
      app.exit(0);
    }).catch(error => { console.error(error); app.exit(1); });
  `);
  execFileSync(electron, ['--user-data-dir=' + join(root, 'isolated'), join(root, 'check.cjs')], { stdio: 'inherit', timeout: 30000 });
  console.log('PASS 设置建议取消或未确认后，隐藏再显示均不恢复预览');
} finally {
  rmSync(root, { recursive: true, force: true });
}
