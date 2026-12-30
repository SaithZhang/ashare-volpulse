// node tests/renderer/workbench.offscreen.mjs。仅加载渲染组件与模拟桥，临时目录随测试删除。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import electron from 'electron';

const root = mkdtempSync(fileURLToPath(new URL('./.desk-', import.meta.url)));
try {
  writeFileSync(join(root, 'index.html'), '<meta charset="utf-8"><div id="root"></div><script type="module" src="./fixture.jsx"></script>');
  writeFileSync(join(root, 'fixture.jsx'), `
    import { createRoot } from 'react-dom/client';
    import { DetailView } from '../../../src/renderer/src/detail/DetailView';
    import { DEFAULT_FUSION_STRATEGY_CONFIG } from '../../../src/core/fusionStrategyEngine';
    import '../../../src/renderer/src/styles/theme.css';
    import { getShanghaiParts } from '../../../src/core/tradingClock';
    const symbol = '588000.SH', name = '科创50ETF', tradeDate = getShanghaiParts(Date.now()).dateStr;
    const createdAt = Date.parse(tradeDate + 'T10:30:10+08:00');
    const shell = { activeDetailTab: 'strategy', activeDetailSymbol: symbol, detailVisible: true, detailFocusSeq: 1, settings: {}, cleanupPromptSeq: 0 };
    const entry = { symbol, name, tradeDate, createdAt, minuteIndex: 60, id: 71, eventType: 'FUSION_BUY',
      fusionMeta: { action: 'BUY', tradeSide: 'FWD', isEntry: true, triggerPrice: 1.2, etfStrategy: 'D' } };
    const exit = { ...entry, id: 72, eventType: 'FUSION_SELL', fusionMeta: { ...entry.fusionMeta, action: 'SELL', isEntry: false } };
    const positions = ['D', 'V3', 'V3-BULL', 'V3-Bear'].map(strategy => ({ symbol, name, strategy, runId: 'run-' + strategy,
      positionId: 'p-' + strategy, entryPrice: 1.2, side: 'FWD', status: 'OPEN', entryAt: createdAt, version: '1' }));
    const watchlist = [{symbol, name}, {symbol:'600176.SH', name:'中国巨石'}].map(w => ({ ...w,
      todaySeries: Array.from({length:80}, (_,minuteIndex) => ({tradeDate, minuteIndex, price:1.2 + minuteIndex / 1000})),
      quote: { tradeDate, timestampMs:createdAt, price:1.26, prevClose:1.21, volumeShares:1000 }, prevSeries:[] }));
    const state = { status: { tradeDate, mode:'LIVE', lastUpdatedAt:createdAt }, marketTotal:{}, indices:[], watchlist,
      intradayBook: {signals:[entry,exit], trades:[{entry}],gaps:[]},
      liveStrategyJournal:{tradeDate, readOnly:false, positions, signals:[
        ...Array.from({length:12}, (_,i) => ({ ...(i % 2 ? exit : entry), ...positions[0],
          positionId:'prior-' + Math.floor(i / 2), id:100+i, minuteIndex:10+i, createdAt:createdAt-(50-i)*60000 })),
        {...entry,...positions[0],id:90}], summaries:[],warnings:[]} };
    const mocks = { getShellState: shell, getMarketState: state, getMonitorConfig: { fusionStrategy: DEFAULT_FUSION_STRATEGY_CONFIG },
      getWatchlist: watchlist, getRecentAlerts: [] };
    const events = {}, writes = [];
    window.api = new Proxy({}, { get(_, name) {
      if (name.startsWith('on')) return cb => { events[name] = cb; return () => {}; };
      return async arg => {
        if (/^(reset|apply|update|setJournal|clear|record)/.test(name)) { writes.push([name,arg]); return {ok:true,message:'ok'}; }
        return mocks[name] ?? null;
      };
    }});
    createRoot(document.getElementById('root')).render(<DetailView/>);
    const el = q => document.querySelector(q);
    const all = q => [...document.querySelectorAll(q)];
    const button = text => all('button').find(b => b.textContent.trim() === text);
    const wait = async (test, message) => {
      for (let i = 0; i < 100; i++) {
        if (test()) return;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      throw Error(message);
    };
    const click = async text => { await wait(() => button(text), text); button(text).click(); };
    window.check = async () => {
      await wait(() => el('.journal svg'), '分时未加载');
      const layout = () => {
        for (const node of all('.detail-body,.journal,.journal > *')) {
          if (node.scrollWidth > node.clientWidth + 1 || node.getBoundingClientRect().bottom > innerHeight)
            throw Error('越界 ' + innerWidth + ' ' + node.className);
        }
      };
      layout();
      if (button('中止此笔') || el('.jm')) throw Error('盯盘不应有管理操作');
      el('svg [role=button]').dispatchEvent(new MouseEvent('click',{bubbles:true}));
      await wait(() => el('[data-signal="71"][aria-pressed=true]'), '图到记录');
      el('[data-signal="72"]').click();
      await wait(() => all('svg [role=button]').at(-1).getAttribute('aria-pressed') === 'true', '同分钟记录到图');
      const silentD = () => all('.desk-position .desk-item').find(b => b.textContent.includes('静默观察 · ETF D'));
      const located = () => {
        const row = el('[data-signal="90"][aria-pressed=true]');
        const box = el('.desk-signals').getBoundingClientRect();
        return row && row.getBoundingClientRect().top >= box.top - 1 && row.getBoundingClientRect().bottom <= box.bottom + 1 &&
          el('svg [role=button][aria-pressed=true]')?.getAttribute('transform').startsWith('translate(166 ');
      };
      silentD().click();
      await wait(located, '静默 D 首次定位失败');
      el('.desk-signals').scrollTop = 0;
      if (located()) throw Error('测试需要开仓记录滚出可视区域');
      silentD().click();
      await wait(located, '再次点击同一笔未恢复图、记录高亮及滚动');
      el('svg [role=button]').dispatchEvent(new MouseEvent('click',{bubbles:true}));
      await wait(() => el('[data-signal="100"][aria-pressed=true]'), '未转到其他图标');
      silentD().click();
      await wait(located, '点其他图标后未能点回同一笔');
      all('.desk-lanes button').find(b => b.textContent.includes('主提醒')).click();
      await wait(() => el('[data-signal="71"]'), '未切回主提醒');
      const search = el('[aria-label=筛选标的]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(search,'巨石');
      search.dispatchEvent(new Event('input',{bubbles:true}));
      await wait(() => all('aside:first-child .desk-item').length === 1 && all('.desk-position').length === 5, '自选筛选干扰持仓');
      await click('临时持仓');
      await click('中止此笔');
      await wait(() => button('确认中止此笔'), '主仓确认');
      layout();
      await click('静默');
      await wait(() => !button('确认中止此笔') && all('.desk-position').length === 4, '筛选未清理确认');
      await click('中止此笔');
      await wait(() => button('确认中止此笔'), '静默确认');
      all('.desk-lanes button').find(b => b.textContent.includes('V3-BULL')).click();
      await wait(() => !button('确认中止此笔'), '换版未清理确认');
      await click('中止此笔');
      await wait(() => button('确认中止此笔'), '等待二次确认');
      el('aside:first-child .desk-item:nth-of-type(2)').click();
      await wait(() => !button('确认中止此笔'), '换股未清理确认');
      el('[aria-label=持仓筛选] input').click();
      await wait(() => all('.desk-position').length === 0, '当前标的筛选');
      el('[aria-label=持仓筛选] input').click();
      await wait(() => el('.desk-position'), '恢复全部');
      el('.desk-position .desk-item').click();
      await wait(() => el('[data-signal="90"]'), '静默 D 未定位');
      await click('中止此笔');
      await click('确认中止此笔');
      await wait(() => writes.length === 1, '静默未发送');
      await click('主提醒');
      await wait(() => all('.desk-position').length === 1, '主仓筛选');
      await click('中止此笔');
      await click('确认中止此笔');
      await wait(() => writes.length === 2, '主仓未发送');
      await click('返回盯盘 ›');
      await wait(() => el('[data-signal="71"]'), '上下文丢失');
      await click('配置此标的 ›');
      await wait(() => el('[aria-label=配置标的]')?.value === symbol, '未带标的到配置');
      const [[silent,s],[main,m]] = writes;
      if (writes.length !== 2 || silent !== 'resetStrategyPosition' || s.runId !== 'run-D' || s.positionId !== 'p-D' ||
        main !== 'resetMainStrategyPosition' || m.symbol !== symbol || m.entryId !== 71 || m.entryAt !== createdAt) throw Error(JSON.stringify(writes));
    };
  `);
  await build({ root, base: './', configFile: false, plugins: [react()], logLevel: 'error' });
  writeFileSync(join(root, 'check.cjs'), `
    const { app, BrowserWindow } = require('electron');
    app.disableHardwareAcceleration(); app.on('window-all-closed', () => {});
    app.whenReady().then(async () => {
      for (const [width,height] of [[960,640],[1180,780]]) {
        const win = new BrowserWindow({ width,height,useContentSize:true,show:false,webPreferences:{offscreen:true,sandbox:true,nodeIntegration:false} });
        win.webContents.on('console-message', e => console.log(e.message));
        await win.loadFile(__dirname + '/dist/index.html');
        await win.webContents.executeJavaScript('window.check()');
        win.destroy();
      }
      app.exit(0);
    }).catch(error => { console.error(error); app.exit(1); });
  `);
  execFileSync(electron, ['--user-data-dir=' + join(root, 'isolated'), join(root, 'check.cjs')], { stdio:'inherit',timeout:30000 });
  console.log('PASS 960×640 / 1180×780 · 双向定位、筛选、确认、IPC 身份、配置跳转');
} finally {
  rmSync(root, { recursive:true, force:true });
}
