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
    import '../../../src/renderer/src/styles/theme.css';
    import { DetailView } from '../../../src/renderer/src/detail/DetailView';
    import { DEFAULT_FUSION_STRATEGY_CONFIG } from '../../../src/core/fusionStrategyEngine';
    import { getShanghaiParts } from '../../../src/core/tradingClock';
    const shell = { activeDetailTab: 'strategy', detailVisible: true, detailFocusSeq: 1, settings: {}, cleanupPromptSeq: 0 };
    const state = { status: { tradeDate: getShanghaiParts(Date.now()).dateStr, mode: 'LIVE' }, marketTotal: {}, indices: [], watchlist: [] };
    const item = { strategyId: 'V3', version: 'd7508da-1', displayName: 'V3', scope: 'etf', symbols: ['588000.SH'],
      enabled: true, revision: 1, openCount: 0, status: 'ENABLED', score: { realized: 0, floating: 0, gaps: 0 } };
    const journal = { tradeDate: state.status.tradeDate, readOnly: false, monitorEnabled: true, positions: [],
      signals: [], summaries: [], warnings: [], catalog: [item] };
    const mocks = { getShellState: shell, getMarketState: state, getMonitorConfig: { fusionStrategy: DEFAULT_FUSION_STRATEGY_CONFIG },
      getWatchlist: [{ symbol: '588000.SH', name: '测试 ETF', customThresholdsJson: null }], getRecentAlerts: [] };
    const events = {}, writes = [];
    window.api = new Proxy({}, { get(_, name) {
      if (name.startsWith('on')) return cb => { events[name] = cb; return () => {}; };
      return async input => {
        if (['applyMainStrategy', 'updateMonitorConfig', 'setJournalEnabled', 'updateWatchlistItem'].includes(name)) writes.push(name);
        if (name === 'setJournalEnabled') {
          window.lastSwitch = input;
          return { ok: true, message: '已保存' };
        }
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
      await click('全局默认');
      for (const cancel of [true, false]) {
        await click('参数设置 ›');
        await wait(() => document.querySelector('#settings-panel-thresholds'), '未打开设置');
        await click('策略配置 ›');
        await wait(() => button('A+#4249'), '未返回全局默认');
        if (button('确认主提醒变更') || writes.length) throw Error('设置跳转携带了版本或发生写入');
        await click('A+#4249');
        await wait(() => button('确认主提醒变更'), '选择版本未预览');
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
      await click('标的配置');
      const single = () => document.querySelector('.sc [role=switch]');
      await wait(single, '没有单只开关');
      single().click();
      await click('取消');
      await wait(() => !button('确认配置变更'), '取消后未消失');
      if (writes.length) throw Error('取消发生写入');
      single().click();
      await wait(() => button('确认配置变更'), '未出现确认');
      const preview = document.querySelector('.sc .journal-confirm');
      if (preview.scrollWidth > preview.clientWidth + 1 || preview.getBoundingClientRect().bottom > innerHeight)
        throw Error('配置预览超出窗口');
      const confirm = button('确认配置变更');
      confirm.click();
      confirm.click();
      await wait(() => writes.length, '未写入');
      if (writes.join() !== 'updateWatchlistItem') throw Error('重复或越界写入 ' + writes.join());
      events.onMarketStateUpdated({ ...state, liveStrategyJournal: journal });
      await click('策略库');
      await click('允许新开');
      await wait(() => button('确认并行变更'), '缺少静默预览');
      events.onMarketStateUpdated({ ...state, liveStrategyJournal: { ...journal, catalog: [{ ...item, revision: 2 }] } });
      await wait(() => !button('确认并行变更'), '过期静默预览仍可提交');
      await click('取消');
      await click('允许新开');
      await click('确认并行变更');
      await wait(() => window.lastSwitch, '静默未提交');
      if (writes.join() !== 'updateWatchlistItem,setJournalEnabled' || window.lastSwitch.revision !== 2 ||
          window.lastSwitch.strategyId !== 'V3' || window.lastSwitch.enabled !== false ||
          window.lastSwitch.tradeDate !== state.status.tradeDate) throw Error('静默变更范围错误');
    };
  `);
  await build({ root, base: './', configFile: false, plugins: [react()], logLevel: 'error' });
  writeFileSync(join(root, 'check.cjs'), `
    const { app, BrowserWindow } = require('electron');
    app.disableHardwareAcceleration();
    app.whenReady().then(async () => {
      const win = new BrowserWindow({ width: 960, height: 640, useContentSize: true, show: false, webPreferences: { offscreen: true, sandbox: true, nodeIntegration: false } });
      for (const [width, height] of [[960, 640], [1180, 780]]) {
        win.setContentSize(width, height);
        await win.loadFile(__dirname + '/dist/index.html');
        await win.webContents.executeJavaScript('window.check()');
      }
      app.exit(0);
    }).catch(error => { console.error(error); app.exit(1); });
  `);
  execFileSync(electron, ['--user-data-dir=' + join(root, 'isolated'), join(root, 'check.cjs')], { stdio: 'inherit', timeout: 30000 });
  console.log('PASS 两种尺寸设置纯跳转、取消、隐藏、重复点击与单只写入范围');
} finally {
  rmSync(root, { recursive: true, force: true });
}
