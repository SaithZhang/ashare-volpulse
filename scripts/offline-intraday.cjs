// 仅加载已构建的渲染器。独立临时目录，行情从父进程 stdin 输入，不启动产品主进程。
const { app, BrowserWindow, ipcMain, session } = require('electron');
const { readFileSync, writeFileSync } = require('node:fs');
const { resolve } = require('node:path');
const assert = require('node:assert/strict');
assert.match(process.env.HOME, /\/intraday-offline-[a-zA-Z0-9]+$/, '请从 verify-intraday.mjs 启动');
const view = process.argv.includes('view');
const market = JSON.parse(readFileSync(0, 'utf8'));
app.setPath('userData', process.env.HOME);
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-features', 'MediaRouter');
app.on('window-all-closed', () => { if (view) app.quit(); });
app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest((d, cb) => cb({ cancel: !d.url.startsWith('file:') }));
  session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  const preload = resolve(process.env.HOME, 'mock.cjs');
  writeFileSync(preload, `
    const {contextBridge,ipcRenderer} = require('electron');
    const {market,mode} = ipcRenderer.sendSync('fixture');
    const api = {
      getMarketState: async () => market, getRecentAlerts: async () => [], getWatchlist: async () => [],
      getShellState: async () => ({settings:{hudMode:mode,muted:true,uiZoomFactor:1},trayStatus:{available:true},
        bossKeyStatus:{},activeDetailTab:'strategy',activeDetailSymbol:'MARKET_TOTAL',detailFocusSeq:1}),
      getMonitorConfig: async () => null, getUpdateState: async () => null, setDetailModalOpen: async () => {},
      openDetail: async o => ipcRenderer.send('open',o.tab), hideDetail: async () => window.close()
    };
    for(const name of ['MarketStateUpdated','ShellStateUpdated','MonitorConfigUpdated','UpdateStateUpdated','AlertTriggered','UiZoomToast'])
      api['on'+name] = () => () => {};
    contextBridge.exposeInMainWorld('api',api);
  `);
  let mode, opened;
  ipcMain.on('fixture', e => { e.returnValue = { market, mode }; });
  ipcMain.on('open', (_, tab) => { opened = tab; });
  for (const [kind, width, height] of [['detail',780,520],['standard',340,540],['minimal',320,212]]) {
    mode = kind;
    const win = new BrowserWindow({ width, height, show: view, frame: view, useContentSize: true,
      webPreferences: { preload, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    const wc = win.webContents;
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('console-message', d => { if (d.level === 'error') console.error(d.message); });
    await win.loadFile(resolve('out/renderer/index.html'), { query: { view: kind === 'detail' ? 'detail' : 'hud' } });
    const run = code => wc.executeJavaScript(code);
    const wait = async selector => {
      for (let n = 0; n < 60; n++) {
        if (await run('!!document.querySelector(' + JSON.stringify(selector) + ')')) return;
        await new Promise(r => setTimeout(r, 50));
      }
      throw Error(kind + ' missing ' + selector);
    };
    const visible = kind === 'minimal' ? market.watchlist.slice(0, 3) : market.watchlist;
    const active = market.intradayBook.trades.filter(t => !t.exit && !t.canceled &&
      visible.some(w => w.symbol === t.entry.symbol));
    await wait(kind === 'detail' ? 'button.intraday-grid' : active.length ? '.hud-simulation' : '.hud-quote-turn');
    if (view) {
      win.setTitle('离线模拟 · ' + market.status.tradeDate + ' 上午 · 只读');
      await run("document.querySelectorAll('.detail-tabs button').forEach(b=>{if(!['分时能量','盘中策略'].includes(b.textContent))b.disabled=true})");
      return;
    }
    const sizes = await run(`Array.from(document.querySelectorAll('.intraday,.intraday-summary,.intraday-summary > div,.intraday-grid,.strategy-tab,.hud-simulation,.hud-minimal-stocks,.hud-actions button,.hud-brand-minimal,.hud-quote-price,.hud-quote-pct,.intraday-grid small')).map(el=>{
      const r=el.getBoundingClientRect(); return [el.className, Math.ceil(r.right), Math.ceil(r.bottom), el.scrollWidth-el.clientWidth];
    })`);
    assert.ok(sizes.every(([,right,,extra]) => right <= width && extra <= 1), JSON.stringify(sizes));
    if (kind === 'detail') {
      assert.equal(await run("document.querySelectorAll('button.intraday-grid').length"), market.intradayBook.trades.length);
      const summary = await run(`Array.from(document.querySelectorAll('.intraday-summary > div'), d =>
        [d.offsetTop, d.querySelector(':scope > div > span').textContent])`);
      assert.equal(summary.length, 4);
      assert.equal(new Set(summary.map(s => s[0])).size, 1);
      assert.ok(summary.every(([, pct]) => /^(?:[+-]\d+\.\d{2}%|0\.00%|—)$/.test(pct)));
      assert.ok(await run("document.querySelector('.intraday').textContent.includes('非账户收益率')"));
      console.log('四项同排', summary.map(s => s[1]));
      await run("document.querySelector('input[name=stock]').value='200';document.querySelector('.intraday form').requestSubmit()");
      await wait('button.intraday-grid');
      assert.ok(await run("document.querySelector('.intraday').textContent.includes('200股')"));
      await run("document.querySelector('button.intraday-grid').click()");
      await wait('.chart-canvas canvas');
      await run("document.querySelector('.strategy-tab').click()");
      await wait('button.intraday-grid');
      assert.equal(await run("document.querySelector('input[name=stock]').value"), '200');
    } else {
      assert.ok(sizes.every(([, ,bottom]) => bottom <= height), JSON.stringify(sizes));
      if (kind === 'minimal') {
        const header = await run(`(() => {
          const h=document.querySelector('.hud-header'), a=h.querySelector('.hud-actions');
          const rect=h.getBoundingClientRect();
          return [getComputedStyle(h).webkitAppRegion,getComputedStyle(a).webkitAppRegion,
            Math.floor(a.getBoundingClientRect().left-rect.left),rect.height,
            ...Array.from(a.querySelectorAll('button'),b=>b.textContent)];
        })()`);
        assert.deepEqual(header.slice(0,2), ['drag','no-drag']);
        assert.ok(header[2] >= 100 && header[3] >= 18);
        assert.deepEqual(header.slice(4), ['盘中策略','标准']);
        console.log('极简顶栏', header);
      }
      if (active.some(t => !t.blocked)) {
        const geometry = () => run(`Array.from(document.querySelectorAll('.hud-quote-row'), row => {
          const r = row.getBoundingClientRect();
          return [r.y, r.height, row.querySelector('.hud-quote-price').getBoundingClientRect().x];
        })`);
        const before = await geometry();
        const count = () => run("document.querySelectorAll('.hud-simulation').length");
        assert.equal(await count(), active.length);
        await new Promise(r => setTimeout(r, 3200));
        assert.equal(await count(), active.filter(t => t.blocked).length);
        assert.deepEqual(await geometry(), before);
        await new Promise(r => setTimeout(r, 3000));
        assert.equal(await count(), active.length);
        assert.deepEqual(await geometry(), before);
      }
      opened = null;
      await run("document.querySelector('.strategy-tab').click()");
      assert.equal(opened, 'strategy');
    }
    console.log('Electron OK', kind, width, height, 'max overflow', Math.max(...sizes.map(s => s[3])));
    win.destroy();
  }
  app.exit(0);
}).catch(e => { console.error(e); app.exit(1); });
