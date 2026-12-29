import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { minuteIndexToLabel } from '../../src/core';
import { PluginHost, createNodeChildProcessTransportFactory } from '../../src/main/plugins';
import { InteractiveReplayController } from '../../src/main/replay';
import { AppDatabase } from '../../src/main/storage/database';
import { DEFAULT_MONITOR_CONFIG } from '../../src/main/storage/monitorSettingsStore';
import { PluginSecretStore } from '../../src/main/storage/pluginSecretStore';
import type { IntradayBarRow, ReplaySessionState } from '../../src/shared/types';
import { hydrateDatabaseFromFixture, loadReplayFixture } from '../replay/replayFixtureUtils';

const pluginPath = path.resolve('examples/plugins/volume-pullback.js');
const id = 'demo.volume-pullback';

// 构造同一段放量突破，逐个改变缩量、缺口、企稳、退出条件。无需读取本机自选。
function seed(db: AppDatabase): string {
  const fixture = loadReplayFixture(path.resolve('tests/fixtures/replay/2026-11-27.fixture.json'));
  hydrateDatabaseFromFixture(db, fixture);
  const cases = [
    ['600519.SH', '冲高回落'], ['510300.SH', '排除基金'], ['000001.SZ', '缺成交额'],
    ['000002.SZ', '没有缩量'], ['300001.SZ', '没有企稳'], ['300002.SZ', '止损'],
    ['600000.SH', '尾盘退出'],
  ] as const;
  cases.forEach(([symbol, name], sortOrder) => {
    db.upsertWatchlistItem({ symbol, name, sortOrder, alertEnabled: true, customThresholdsJson: null });
    let cumVolume = 0;
    let cumTurnover = 0;
    const bars = Array.from({ length: 240 }, (_, m): IntradayBarRow => {
      let price = [102, 100.6, 100.7, 101, 103, 102.4][m - 6] ?? 100;
      if (name === '没有企稳' && m === 8) price = 100.5;
      if (name === '止损' && m >= 10) price = 99;
      if (name === '尾盘退出' && m >= 10) price = 101;
      const heavy = name === '没有缩量' && m >= 7 && m <= 9;
      const shares = m === 6 ? 30000 : heavy ? 20000 : 10000;
      cumVolume += shares;
      cumTurnover += shares * price;
      return {
        symbol, tradeDate: fixture.tradeDate, minuteIndex: m, minuteStr: minuteIndexToLabel(m),
        price, cumVolume, cumTurnover, source: 'tencent',
        barTurnover: name === '缺成交额' && m === 7 ? null : shares * price,
      };
    });
    db.upsertIntradayBars(bars);
  });
  return fixture.tradeDate;
}

const pluginAlerts = (s: ReplaySessionState) => s.alerts.filter((a) => a.pluginMeta?.pluginId === id);

describe('放量后缩量回踩 JS 演示', () => {
  it('实盘、陈旧行情和未闭合分钟均不运行', async () => {
    const { default: plugin } = await import(pluginPath);
    expect(plugin.evaluate({ mode: 'LIVE', elapsedSeconds: 60 })).toEqual({});
    expect(plugin.evaluate({ mode: 'REPLAY', elapsedSeconds: 59 })).toEqual({});
    expect(plugin.evaluate({ mode: 'REPLAY', elapsedSeconds: 60, stale: true })).toEqual({});
  });

  it('独立子进程重放只给个股标记 B/S，切换进度和临时参数不改变实盘', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volume-pullback-'));
    const db = new AppDatabase(':memory:');
    const host = new PluginHost({
      database: db, userDataDir: dir,
      secretStore: new PluginSecretStore({ encryptedFilePath: path.join(dir, 'secrets.enc') }),
      workerEntryPath: path.resolve('src/main/plugins/workerEntry.ts'),
      transportFactory: createNodeChildProcessTransportFactory(),
    });
    const replay = new InteractiveReplayController({
      database: db, pluginHost: host, getLiveMonitorConfig: () => DEFAULT_MONITOR_CONFIG,
    });
    try {
      const preview = host.previewImportFile(pluginPath);
      expect(preview.staticMeta.id).toBe(id);
      const result = await host.commitImport(preview.previewToken, { enabled: false, replayEnabled: false });
      expect(result.ok).toBe(true);
      await replay.loadDate(seed(db));
      await replay.setStrategy(`plugin:${id}`);
      const end = await replay.seek(240);
      expect(end.replayPlugins?.error).toBeNull();
      expect(end.replayPlugins?.overlaysBySymbol['600519.SH'].lines[0].id).toBe('vwap');
      expect(end.replayPlugins?.overlaysBySymbol['510300.SH']).toBeUndefined();
      const alerts = pluginAlerts(end);
      expect(alerts).toHaveLength(6);
      const times = (symbol: string) => alerts.filter((a) => a.symbol === symbol)
        .sort((a, b) => a.minuteIndex - b.minuteIndex)
        .map((a) => [a.minuteIndex, a.pluginMeta?.chartMarker?.label]);
      expect(times('600519.SH')).toEqual([[9, 'B'], [11, 'S']]);
      expect(times('300002.SZ')).toEqual([[9, 'B'], [10, 'S']]);
      expect(times('600000.SH')).toEqual([[9, 'B'], [230, 'S']]);
      const recorded = await replay.setStrategy('recorded');
      expect(recorded.strategyChoice).toBe('recorded');
      expect(pluginAlerts(recorded)).toHaveLength(0);
      expect(recorded.replayPlugins?.overlaysBySymbol).toEqual({});
      expect(recorded.replayPlugins?.enabledPluginIds).toEqual([]);
      await replay.setStrategy(`plugin:${id}`);
      expect(pluginAlerts(await replay.seek(240))).toEqual(alerts);
      expect(pluginAlerts(await replay.seek(9))).toHaveLength(0); // 只回升一分钟
      expect(pluginAlerts(await replay.seek(10))).toHaveLength(3);
      await replay.updateReplayPlugins({
        configOverrides: { [id]: { global: { surge: 4, shrink: 50 }, perSymbol: {} } },
      });
      expect(pluginAlerts(await replay.seek(240))).toHaveLength(0);
      expect(host.getSnapshot().plugins[0]).toMatchObject({
        enabled: false, replayEnabled: false, configValues: { global: { surge: 2 } },
      });
      expect(db.getAlertEvents()).toHaveLength(0);
    } finally {
      replay.dispose();
      await host.dispose();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
