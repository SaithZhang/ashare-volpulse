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
    import { StrategyCenter } from '../../../src/renderer/src/detail/StrategyCenter';
    import { DetailView } from '../../../src/renderer/src/detail/DetailView';
    import { DEFAULT_FUSION_STRATEGY_CONFIG } from '../../../src/core/fusionStrategyEngine';
    import { getShanghaiParts } from '../../../src/core/tradingClock';
    const shell = { activeDetailTab: 'strategy', detailVisible: true, detailFocusSeq: 1, settings: {}, cleanupPromptSeq: 0 };
    const state = { status: { tradeDate: getShanghaiParts(Date.now()).dateStr, mode: 'LIVE' }, marketTotal: {}, indices: [], watchlist: [] };
    const item = { strategyId: 'V3', version: 'd7508da-1', displayName: 'V3', scope: 'etf', symbols: ['588000.SH'],
      enabled: true, revision: 1, openCount: 0, status: 'ENABLED', score: { realized: 0, floating: 0, gaps: 0 } };
    const journal = { tradeDate: state.status.tradeDate, readOnly: false, monitorEnabled: true, positions: [],
      signals: [], summaries: [], warnings: [], catalog: [item] };
    const mocks = { getShellState: shell, getMarketState: state, getMonitorConfig: { alertsEnabled: true, fusionStrategy: { ...DEFAULT_FUSION_STRATEGY_CONFIG, enabled: true } },
      getWatchlist: [{ symbol: '588000.SH', name: '测试 ETF', customThresholdsJson: null },
        ...Array.from({ length: 20 }, (_, i) => ({ symbol: (600000 + i) + '.SH', name: '股票' + i, customThresholdsJson: null })),
        { symbol: '159915.SZ', name: '末行 ETF', customThresholdsJson: JSON.stringify({ etfStrategy: 'D' }) }], getRecentAlerts: [] };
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
    const root = createRoot(document.getElementById('root'));
    root.render(<DetailView/>);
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
      await click('盘中策略');
      await click('策略配置');
      await wait(() => button('标的配置')?.ariaPressed === 'true' &&
        document.querySelector('.sc-picker')?.offsetWidth >= 210 &&
        document.querySelector('[data-config-code][aria-pressed=true]')?.dataset.configCode === '588000.SH',
        '普通进入策略配置未默认显示标的左栏');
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
      const active = () => document.querySelector('button[data-config-code][aria-pressed=true]');
      const search = document.querySelector('input[aria-label=查找标的]');
      const find = value => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, value);
        search.dispatchEvent(new Event('input', { bubbles: true }));
      };
      const list = document.querySelector('.sc-assets');
      const picker = document.querySelector('.sc-picker');
      if (!active().textContent.includes('账本未齐') || picker.offsetWidth < 210 || picker.offsetWidth > 240 ||
          list.scrollHeight <= list.clientHeight || list.clientHeight < 110) throw Error('摘要列或缺账本状态异常');
      find('末行');
      await wait(() => active()?.dataset.configCode === '159915.SZ', '仍选中过滤前标的');
      if (!single().ariaLabel.includes('159915') || !active().textContent.includes('单只指定') ||
          active().querySelector('b').textContent !== 'D') throw Error('单只摘要与编辑器不一致');
      active().click();
      find('无此标的');
      await wait(() => !active() && !single(), '空结果仍可编辑');
      document.querySelector('[aria-label=清空查找]').click();
      await wait(() => active()?.dataset.configCode === '159915.SZ' && list.scrollTop > 0, '清空未恢复选中与滚动');
      search.focus();
      events.onMarketStateUpdated({ ...state, liveStrategyJournal: journal, fusion: { positions: [] }, intradayBook: { signals: [], trades: [], gaps: [] } });
      await wait(() => active()?.textContent.includes('跟踪中'), '行情未刷新');
      if (active().dataset.configCode !== '159915.SZ' || document.activeElement !== search) throw Error('刷新丢失选择或焦点');
      active().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
      await wait(() => active()?.dataset.configCode === '600019.SH', '方向键未切换');
      find('588000');
      await wait(() => active()?.dataset.configCode === '588000.SH', '代码筛选失败');
      active().click();
      find('');
      await wait(() => list.children.length === 22, '未恢复列表');
      if (writes.length) throw Error('切换时意外写入');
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
      root.render(<StrategyCenter key="suggestion" market={state} suggested="stock-trail" onSuggestionConsumed={() => {}}/>);
      await wait(() => button('全局默认')?.ariaPressed === 'true' && button('确认主提醒变更'), '建议未进入全局预览');
      await click('取消');
      const direct = replay => root.render(<main className="detail-body" style={{ height: '100%' }}>
        <StrategyCenter focusEtf="159915.SZ" market={{ ...state, status: { ...state.status, replay } }}/>
      </main>);
      direct();
      await wait(() => active()?.dataset.configCode === '159915.SZ' &&
        active().getBoundingClientRect().bottom <= active().parentElement.getBoundingClientRect().bottom + 1, '直达未滚到末行');
      direct({ active: true });
      await wait(() => single()?.disabled && document.querySelector('.sc-editor select')?.disabled, '回放仍可写');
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
  console.log('PASS 两种尺寸列表、搜索、键盘、刷新焦点、设置纯跳转、取消、隐藏、重复点击与单只写入范围');
} finally {
  rmSync(root, { recursive: true, force: true });
}
