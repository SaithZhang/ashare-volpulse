// node scripts/verify-intraday.mjs [YYYY-MM-DD] [--frames]
// SQLite readOnly 即 SQLITE_OPEN_READONLY (mode=ro)，不设置 immutable，保留 WAL 可见性。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import electron from 'electron';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';

const date = process.argv.slice(2).find(a => !a.startsWith('--')) ?? '2026-12-29';
const start = Date.parse(date + 'T09:30:00+08:00');
const end = start + 120 * 60000;
const db = new DatabaseSync(join(homedir(), 'Library/Application Support/ashare-volpulse/ashare-volpulse.sqlite'), { readOnly: true });
const vite = await createServer({ configFile: false, logLevel: 'error', appType: 'custom',
  server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
try {
  db.exec('PRAGMA query_only=ON; BEGIN');
  const { readIntradayEvents } = await vite.ssrLoadModule('/src/main/storage/intradayEvents.ts');
  const { buildIntradayBook, priceIntradayBook } = await vite.ssrLoadModule('/src/shared/intradayTrades.ts');
  const { buildEnergyChartDataset } = await vite.ssrLoadModule('/src/shared/chartData.ts');
  const { buildEnergyChartOption } = await vite.ssrLoadModule('/src/renderer/src/detail/chartOption.ts');
  const events = readIntradayEvents(db, date, end);
  const raw = events.filter(e => e.tradeDate === date && e.createdAt >= start && !/^\[(模拟测试|回放)\]/.test(e.message));
  assert.ok(raw.length, '没有上午提醒');
  const prevDate = db.prepare('SELECT max(trade_date) d FROM intraday_bars WHERE trade_date < ?').get(date).d;
  const bars = db.prepare(`SELECT symbol, trade_date tradeDate, minute_index minuteIndex, minute_str minuteStr,
    price, cum_volume cumVolume, cum_turnover cumTurnover, bar_turnover barTurnover
    FROM intraday_bars WHERE symbol=? AND trade_date=? AND minute_index BETWEEN ? AND ? ORDER BY minute_index`);
  const symbols = new Set([...raw, ...buildIntradayBook(date, start - 1, events).trades.map(t => t.entry)].map(e => e.symbol));
  const watchlist = [...symbols].map(symbol => ({
    symbol, name: raw.find(e => e.symbol === symbol)?.name ?? symbol, isIndex: false,
    todaySeries: [], prevSeries: bars.all(symbol, prevDate, 239, 239), quote: null, metrics: null,
    auctionTurnover: null, prevAuctionTurnover: null, prevFullDayTurnover: null, degraded: false,
  }));
  const history = watchlist.map(w => bars.all(w.symbol, date, 0, 119));
  db.close();
  let result, market;
  for (let i = 0; i < 120; i++) {
    // 分钟 i 结束时可见该根收盘价。下一分钟第 0 秒的信号归下一帧，11:30 收口例外。
    const cutoff = start + (i + 1) * 60000 - (i === 119 ? 0 : 1);
    watchlist.forEach((w, j) => {
      const bar = history[j].find(b => b.minuteIndex === i);
      assert.ok(bar, w.symbol + ' 缺分钟 ' + i);
      w.todaySeries.push(bar);
    });
    const book = buildIntradayBook(date, cutoff, events.filter(e => e.createdAt <= cutoff));
    market = { status: { mode: i === 119 ? 'REPLAY' : 'LIVE', phase: i === 119 ? 'LUNCH_BREAK' : 'MORNING_SESSION',
      tradeDate: date, prevTradeDate: prevDate, lastUpdatedAt: cutoff, stale: false, degradedReasons: [] },
      intradayBook: book, indices: [], watchlist, recentAlerts: [], marketTotal: { todaySeries: [], prevSeries: [] } };
    result = priceIntradayBook(book, date, prevDate, watchlist, undefined, market.status);
    const expected = raw.filter(e => e.createdAt <= cutoff);
    assert.equal(book.signals.length, expected.length);
    assert.deepEqual(book.gaps, []);
    for (const { symbol } of watchlist) {
      const data = buildEnergyChartDataset({ market, symbol, alerts: [] });
      const option = buildEnergyChartOption(data);
      const points = option.series.find(s => s.id === 'recorded-fusion-signals')?.data ?? [];
      const refs = expected.filter(e => e.symbol === symbol);
      assert.equal(points.length, refs.length);
      refs.forEach((e, k) => {
        const slot = Math.min(120, 1 + Math.floor((e.createdAt - start) / 60000));
        assert.deepEqual(points[k].value, [slot, e.fusionMeta.triggerPrice]);
        assert.equal(points[k].label.formatter, e.fusionMeta.limitBlocked ? '缓' : e.eventType === 'FUSION_BUY' ? 'B' : 'S');
        const time = new Date(e.createdAt + 28800000).toISOString().slice(11, 19);
        assert.ok(option.tooltip.formatter([{ axisValueIndex: slot }]).includes(time));
      });
    }
    // 对照原始触发价与开平标识，确保没有完整漏掉某一对信号。
    const legs = result.rows.flatMap(t => [t.entry, t.exit, t.blocked])
      .filter(e => e?.tradeDate === date).map(e => e.id).sort();
    assert.deepEqual(legs, expected.map(e => e.id).sort());
    let realized = 0, floating = 0, daily = 0;
    let closedBase = 0, openBase = 0, dailyBase = 0;
    for (const t of result.rows) {
      if (t.canceled) continue;
      const w = watchlist.find(w => w.symbol === t.entry.symbol);
      if (t.exit) {
        assert.equal(t.exit.symbol, t.entry.symbol);
        assert.notEqual(t.exit.eventType, t.entry.eventType);
        assert.ok(t.exit.createdAt >= t.entry.createdAt && !t.exit.fusionMeta.limitBlocked);
        if (!t.edited) assert.equal(t.exit.fusionMeta.entryPrice, t.entry.fusionMeta.triggerPrice);
      }
      const p = t.exit?.fusionMeta.triggerPrice ?? w.todaySeries.at(-1).price;
      const multiplier = (t.entry.eventType === 'FUSION_BUY' ? 1 : -1) * (/ETF/i.test(w.name) ? 10000 : 100);
      const pnl = Math.round((p - t.entry.fusionMeta.triggerPrice) * multiplier * 100);
      const inc = Math.round((p - (t.entry.tradeDate === date ? t.entry.fusionMeta.triggerPrice : w.prevSeries[0].price)) * multiplier * 100);
      assert.equal(t.gross, pnl / 100);
      assert.ok(Math.abs(t.pct - pnl / Math.abs(multiplier) / t.entry.fusionMeta.triggerPrice) < 1e-7);
      assert.equal(t.daily, inc / 100);
      const principal = t.entry.fusionMeta.triggerPrice * Math.abs(multiplier);
      if (t.exit) {
        realized += pnl;
        closedBase += principal;
      } else {
        floating += pnl;
        openBase += principal;
      }
      daily += inc;
      dailyBase += t.entry.tradeDate === date ? principal : w.prevSeries[0].price * Math.abs(multiplier);
    }
    assert.deepEqual([result.realized, result.floating, result.total, result.daily],
      [realized / 100, floating / 100, (realized + floating) / 100, daily / 100]);
    // 盈亏为分，名义金额为元，两者之商即百分数。
    for (const [actual, cents, base] of [
      [result.realizedPct, realized, closedBase], [result.floatingPct, floating, openBase],
      [result.totalPct, realized + floating, closedBase + openBase], [result.dailyPct, daily, dailyBase],
    ]) {
      if (base) assert.ok(Number.isFinite(actual) && Math.abs(actual - cents / base) < 1e-8);
      else assert.equal(actual, null);
    }
    if (process.argv.includes('--frames')) console.log(['FRAME', i, book.signals.length, result.realized ?? 'null', result.floating ?? 'null', result.total ?? 'null', result.daily ?? 'null'].join('|'));
  }
  if (process.argv.includes('--smoke') || process.argv.includes('--view')) {
    const home = mkdtempSync(join(tmpdir(), 'intraday-offline-'));
    try {
      const child = spawnSync(electron, ['--user-data-dir=' + home, 'scripts/offline-intraday.cjs',
        process.argv.includes('--view') ? 'view' : 'smoke'], {
        input: JSON.stringify(market), env: { HOME: home, PATH: process.env.PATH, TMPDIR: home },
        stdio: ['pipe', 'inherit', 'inherit'],
      });
      assert.equal(child.status, 0, child.error?.message);
    } finally { rmSync(home, { recursive: true, force: true }); }
  }
  if (!process.argv.includes('--frames')) {
    const leg = e => e && [e.fusionMeta.action, new Date(e.createdAt + 28800000).toISOString().slice(0, 19), e.fusionMeta.triggerPrice].join(' ');
    for (const t of result.rows) console.log(t.entry.symbol, leg(t.entry), leg(t.exit) ?? 'OPEN', t.current, t.quantity, t.pct?.toFixed(2), t.gross, t.daily);
    const { realized, floating, total, daily, realizedPct, floatingPct, totalPct, dailyPct } = result;
    console.log('加权收益率 (%)', { realizedPct, floatingPct, totalPct, dailyPct });
    console.log('120 帧通过', market.intradayBook.signals.length, '点', { realized, floating, total, daily });
  }
} finally {
  if (db.isOpen) db.close();
  await vite.close();
}
