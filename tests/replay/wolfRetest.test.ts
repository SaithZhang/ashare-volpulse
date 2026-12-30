import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { minuteIndexToLabel } from '../../src/core/tradingClock';
import { PluginHost, createNodeChildProcessTransportFactory } from '../../src/main/plugins';
import { InteractiveReplayController } from '../../src/main/replay';
import { AppDatabase } from '../../src/main/storage/database';
import { DEFAULT_MONITOR_CONFIG } from '../../src/main/storage/monitorSettingsStore';
import { PluginSecretStore } from '../../src/main/storage/pluginSecretStore';
import { createPluginHelpers } from '../../src/shared/pluginHelpers';
import { sanitizeConfigValues, validatePluginManifest } from '../../src/shared/pluginSanitizers';
import type { PluginSignalOutput } from '../../src/shared/pluginTypes';

const file = path.resolve('examples/plugins/wolf-retest.js');
const id = 'research.wolf-retest';
const symbol = '588170.SH';

// 买点来自上一分钟。给当帧塞入极端价格，确认它不会提前改变退出。
async function series(prices: number[], global = {}, base = 114, missing = -1, secondAmount = 20) {
  const { default: plugin } = await import(file);
  const config = sanitizeConfigValues(plugin.configSchema, { global });
  const state = {};
  const result: [number, string][] = [];
  const todaySeries = Array.from({ length: base + prices.length + 1 }, (_, minuteIndex) => ({
    minuteIndex, price: prices[minuteIndex - base] ?? 100, cumTurnoverCny: 1000, cumVolumeShares: 10,
    barTurnoverCny: minuteIndex === base + missing && missing >= 0 ? null :
      minuteIndex <= base + 1 ? 100 : secondAmount,
  }));
  for (let i = 0; i < prices.length; i++) {
    const minuteIndex = base + i + 1;
    const ctx = {
      state, config, helpers: createPluginHelpers(), mode: 'REPLAY', elapsedSeconds: 60,
      isContinuousTrading: true, minuteIndex,
      replayEntry: { buys: i === 0 ? { [symbol]: prices[0] } : {}, warnings: [] },
      watchlist: [{ symbol, name: 'ETF', todaySeries: todaySeries.slice(0, minuteIndex + 1) }],
    };
    for (const s of plugin.evaluate(ctx).signals as PluginSignalOutput[]) result.push([i, s.tag!]);
    expect(plugin.evaluate(ctx).signals).toEqual([]);
  }
  return result;
}

describe('狼大二冲 JS 仅回放', () => {
  it('实盘、竞价、缺宿主能力、非法来源均不产生信号', async () => {
    const { default: p } = await import(file);
    expect(p.evaluate({ mode: 'LIVE', elapsedSeconds: 60, isContinuousTrading: true, minuteIndex: 30 })).toEqual({});
    expect(p.evaluate({ mode: 'REPLAY', elapsedSeconds: 60, isContinuousTrading: false })).toEqual({});
    expect(() => p.evaluate({ mode: 'REPLAY', elapsedSeconds: 60, isContinuousTrading: true, minuteIndex: 30 })).toThrow('买点接口');
    expect(validatePluginManifest({ ...p, replayEntrySource: 'current' }).ok).toBe(false);
  });

  it('真实反弹才计时，折叠午休，比较峰值均额，允许改为到时退出', async () => {
    const path = [100, 102, 101, 101, 101, 101, 101.8, 101.6, 101.6, 101.6];
    const early = { sellOnTurn: true };
    expect(await series(path)).toEqual([[0, 'D 正 T']]);
    expect(await series(path, early)).toEqual([[0, 'D 正 T'], [7, '二冲回落']]);
    expect(await series(path, { waitMinutes: 3 })).toEqual([[0, 'D 正 T'], [9, '二冲到时']]);
    expect(await series(path, { ...early, shrinkRatio: 0.1 })).toHaveLength(1);
    expect(await series(path, early, 114, 4)).toHaveLength(1);
    expect(await series(path, early, 114, -1, 110)).toHaveLength(1);
    expect(await series([100, 101, 100.96, 100.9, 100.82, 100.74, 100.6, 100.4], early)).toHaveLength(1);
    expect(await series([...path.slice(0, 7), 103, 102.5, 102], early)).toHaveLength(1);
  });

  it('观察期破黄线立即退出，硬止损与尾盘各自生效', async () => {
    expect((await series([100, 102, 101, 101.6, 99.9])).at(-1)).toEqual([4, '二冲破黄线']);
    expect(await series([100, 102, 101, 101.6, 99.9], { vwapBufferPct: 0.2, sellOnTurn: false })).toHaveLength(1);
    expect((await series([100, 98])).at(-1)).toEqual([1, '硬止损']);
    expect((await series(Array(26).fill(100), {}, 209)).at(-1)).toEqual([25, '尾盘结束']);
  });

  it('通过真实回放 Worker 跟随 D 当前帧正 T，排除反 T 买回，调参和回退不写实盘', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wolf-retest-'));
    const db = new AppDatabase(':memory:');
    const host = new PluginHost({
      database: db, userDataDir: root, workerEntryPath: path.resolve('src/main/plugins/workerEntry.ts'),
      transportFactory: createNodeChildProcessTransportFactory(),
      secretStore: new PluginSecretStore({ encryptedFilePath: path.join(root, 'secrets.enc') }),
    });
    const replay = new InteractiveReplayController({ database: db, pluginHost: host, getLiveMonitorConfig: () => DEFAULT_MONITOR_CONFIG });
    try {
      const dates = ['2026-11-24', '2026-11-25'];
      db.upsertTradingDays(dates.map(date => ({ date, isOpen: true })));
      const reverse = '510300.SH';
      for (const [sortOrder, code] of [symbol, reverse].entries()) {
        db.upsertWatchlistItem({ symbol: code, name: code, sortOrder, alertEnabled: true, customThresholdsJson: null });
      }
      for (const tradeDate of dates) for (const code of [symbol, reverse, '000001.SH', '399106.SZ', '000016.SH', '000852.SH']) {
        let cumTurnover = 0;
        db.upsertIntradayBars(Array.from({ length: 240 }, (_, t) => {
          const etf = (code === symbol || code === reverse) && tradeDate === dates[1];
          const barTurnover = !etf ? 100000000 : t < 20 ? 100 : t < 25 ? 50 : t < 30 ? 160 : 100;
          cumTurnover += barTurnover;
          const price = !etf || t < 29 ? 1 : code === reverse ? (t < 45 ? 0.995 : 1.005) : t === 29 ? 1.005 : 1;
          return { symbol: code, tradeDate, minuteIndex: t, minuteStr: minuteIndexToLabel(t),
            price, cumTurnover, cumVolume: cumTurnover, barTurnover, source: 'tencent' };
        }));
      }
      const preview = host.previewImportFile(file);
      expect((await host.commitImport(preview.previewToken, { enabled: false, replayEnabled: false })).ok).toBe(true);
      await replay.setStrategy(`plugin:${id}`);
      await replay.loadDate(dates[1]);
      expect((await replay.seek(30)).alerts.filter(x => x.pluginMeta)).toEqual([]);
      const end = await replay.seek(240);
      expect(end.replayPlugins?.error).toBeNull();
      const compare = await replay.compareStrategies(['D', `plugin:${id}`]);
      const native = compare!.native.D!.signals;
      expect(native.some(x => x.symbol === reverse && x.fusionMeta.action === 'BUY')).toBe(true);
      expect(compare!.markers.map(x => [x.symbol, x.minuteIndex, x.chartMarker?.label])).toEqual([
        [symbol, 30, 'B'], [symbol, 235, 'S'],
      ]);
      expect(compare!.markers[0].chartMarker?.price).toBe(native.find(x => x.symbol === symbol)!.fusionMeta.triggerPrice);
      await replay.updateReplayPlugins({ configOverrides: { [id]: { global: { closeMinutes: 8 }, perSymbol: {} } } });
      const alerts = (await replay.seek(240)).alerts.filter(x => x.pluginMeta);
      expect(alerts.map(x => x.minuteIndex)).toEqual([232, 30]);
      expect((await replay.seek(30)).alerts.filter(x => x.pluginMeta)).toEqual([]);
      expect(host.getSnapshot().plugins[0]).toMatchObject({ enabled: false, replayEnabled: false, configValues: {global: {closeMinutes: 5}} });
      expect(db.getFusionPositions()).toEqual([]);
      expect(db.getAlertEvents()).toEqual([]);
    } finally {
      replay.dispose();
      await host.dispose();
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
