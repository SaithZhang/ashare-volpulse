// node tests/renderer/energyChart.offscreen.mjs。只挂载详情组件，无正式主进程或 preload。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import electron from 'electron';

const root = mkdtempSync(fileURLToPath(new URL('./.energy-', import.meta.url)));
try {
  writeFileSync(join(root, 'index.html'), '<meta charset="utf-8"><div id="root"></div><script type="module" src="./fixture.jsx"></script>');
  writeFileSync(join(root, 'fixture.jsx'), `
    import { createRoot } from 'react-dom/client';
    import { getInstanceByDom } from 'echarts/core';
    import { DetailView } from '../../../src/renderer/src/detail/DetailView';
    import '../../../src/renderer/src/styles/theme.css';

    const symbol = '600176.SH', name = '样本股', tradeDate = '2026-12-30';
    const createdAt = Date.parse(tradeDate + 'T09:31:10+08:00');
    const buy = { id:1, symbol, name, tradeDate, createdAt, minuteIndex:1, eventType:'FUSION_BUY',
      fusionMeta:{ action:'BUY', triggerPrice:12, tradeSide:'FWD', isEntry:true } };
    const sell = { ...buy, id:2, minuteIndex:2, createdAt:createdAt+60000, eventType:'FUSION_SELL',
      fusionMeta:{ action:'SELL', triggerPrice:13, tradeSide:'FWD', isEntry:false } };
    const stock = { symbol, name, prevSeries:[], todaySeries:[0,1,2].map(minuteIndex =>
      ({ minuteIndex, tradeDate, price:12, cumTurnover:1000*(minuteIndex+1) })) };
    const state = { status:{ tradeDate, mode:'LIVE', degradedReasons:[] }, marketTotal:{todaySeries:[],prevSeries:[]},
      watchlist:[stock], indices:[{ ...stock, symbol:'000001.SH', name:'上证指数', isIndex:true }],
      intradayBook:{ signals:[buy,{...sell,tradeDate:'2026-12-29'}], trades:[], gaps:[] } };
    const mocks = {
      getShellState:{ activeDetailTab:'chart', activeDetailSymbol:symbol, detailVisible:true, detailFocusSeq:1, settings:{} },
      getMarketState:state, getWatchlist:[stock], getMonitorConfig:{ fusionStrategy:{ stockStrategy:'stock-trail' } },
      getRecentAlerts:[{ symbol, name, tradeDate, createdAt, minuteIndex:1, id:8, isRead:true, message:'提醒',
        eventType:'PLUGIN_SIGNAL', pluginMeta:{ chartMarker:{ label:'实际插件', price:12 } } }],
      getLivePluginOverlays:{ bySymbol:{ [symbol]:{ markers:[{ id:'m', pluginId:'p', label:'叠加层',
        slotIndex:1, axis:'price', value:12, shape:'triangleUp', color:'#ff0000' }] } } }
    };
    const events = {}, writes = [], trials = [];
    let release;
    window.api = new Proxy({}, { get(_, key) {
      if (key.startsWith('on')) return cb => { events[key] = cb; return () => {}; };
      return async arg => {
        if (key === 'compareStrategies') { trials.push(key); return null; }
        if (key === 'observeFusion') {
          trials.push(arg);
          if (arg === 'stock-trail') await new Promise(resolve => { release = resolve; });
          return { tradeDate, signals:[sell], carried:[], warnings:[] };
        }
        if (!key.startsWith('get') && key !== 'setDetailModalOpen') writes.push(key);
        return mocks[key] ?? null;
      };
    }});
    createRoot(document.getElementById('root')).render(<DetailView/>);
    const el = q => document.querySelector(q);
    const wait = async (check, why) => {
      for (let i=0; i<100; i++) {
        if (check()) return;
        await new Promise(resolve => setTimeout(resolve,25));
      }
      throw Error(why + ' ' + document.body.innerText.slice(0,350));
    };
    const click = async text => {
      const btn = () => [...document.querySelectorAll('button')].find(b => b.textContent.trim().startsWith(text));
      await wait(btn,text);
      btn().click();
    };
    const series = () => {
      const host = el('[_echarts_instance_]');
      return host && getInstanceByDom(host)?.getOption()?.series;
    };
    const verify = async badges => {
      await wait(() => {
        const data = series();
        const marks = data?.find(s => s.id === 'recorded-fusion-signals')?.data ?? [];
        return data && marks.map(d => d.label.formatter).join('') === badges &&
          el('.pill-stock.active')?.textContent.replaceAll(' ','') === name+badges &&
          (el('.detail-symbol-head b')?.textContent[0] ?? '') === (badges.at(-1) ?? '');
      },'实际信号 ' + badges);
      if (el('.strategy-view-switch,.observation-bar,select,.intraday') ||
          /单策略|多策略对照|个股主提醒/.test(document.body.textContent)) throw Error('分时出现策略操作');
      if (el('.detail-body').scrollWidth > el('.detail-body').clientWidth+1) throw Error('水平溢出');
    };
    window.check = async () => {
      await verify('B');
      if (trials.length) throw Error('分时启动试算');
      await click('上证指数');
      await wait(() => el('.detail-symbol-head')?.textContent.includes('000001.SH'),'指数切换');
      await click(name);
      await verify('B');
      await click('盘中策略');
      await click('独立试算');
      await wait(() => trials.includes('compareStrategies'),'对照入口');
      await click('单策略');
      const choose = async choice => {
        await wait(() => el('[aria-label=盘中买卖点]'),'试算入口');
        const select = el('[aria-label=盘中买卖点]');
        select.value = choice;
        select.dispatchEvent(new Event('change',{ bubbles:true }));
      };
      await choose('stock');
      await wait(() => el('.observation-bar b')?.textContent.startsWith('S'),'试算 S');
      await click('分时能量');
      await verify('B');
      const markers = series().flatMap(s => s.data ?? []).map(d => d?.meta?.label);
      if (!markers.includes('实际插件') || !markers.includes('叠加层')) throw Error('缺插件提醒或叠加层');
      await click('盘中策略');
      await click('独立试算');
      await choose('stock-trail');
      await wait(() => release,'延迟试算');
      await click('自选股');
      await wait(() => el('.wl-col-name'),'自选');
      el('.wl-col-name').click();
      await verify('B');
      const count = trials.length;
      release();
      await click('异动事件流');
      await wait(() => el('.alert-row.clickable'),'异动');
      el('.alert-row.clickable').click();
      await verify('B');
      const status = { ...state.status, mode:'REPLAY' };
      events.onMarketStateUpdated({ ...state, status, intradayBook:{ ...state.intradayBook, signals:[buy,sell] } });
      await verify('BS');
      for (const [stepIndex, badges] of [[1,''],[2,'B'],[3,'BS'],[0,'']]) {
        events.onMarketStateUpdated({ ...state, status:{ ...status, replay:{ active:true, tradeDate, stepIndex, totalSteps:241 } },
          intradayBook:{ ...state.intradayBook, signals:[buy,sell] } });
        await verify(badges);
      }
      if (trials.length !== count || writes.length) throw Error(JSON.stringify({ trials,writes }));
    };
  `);
  await build({ root, base:'./', configFile:false, plugins:[react()], logLevel:'error' });
  writeFileSync(join(root,'check.cjs'), `
    const { app, BrowserWindow } = require('electron');
    app.disableHardwareAcceleration();
    app.on('window-all-closed', () => {});
    app.whenReady().then(async () => {
      for (const [width,height] of [[960,640],[1180,780]]) {
        const win = new BrowserWindow({ width,height,useContentSize:true,show:false,
          webPreferences:{ offscreen:true,sandbox:true,nodeIntegration:false } });
        win.webContents.on('console-message', e => console.log(e.message));
        await win.loadFile(__dirname+'/dist/index.html',{search:'compare=1'});
        await win.webContents.executeJavaScript('window.check()');
        win.destroy();
      }
      app.exit(0);
    }).catch(error => { console.error(error); app.exit(1); });
  `);
  execFileSync(electron, ['--user-data-dir='+join(root,'profile'),join(root,'check.cjs')], {
    env:{ ...process.env, HOME:root, TMPDIR:root+'/' }, stdio:'inherit', timeout:30000,
  });
  console.log('PASS 分时能量 960×640 / 1180×780');
} finally {
  rmSync(root,{ recursive:true,force:true });
}
