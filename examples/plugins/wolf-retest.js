// 狼大 8 月 4 日、12 月 24 日的二冲卖法，数值是可调的研究假设。
// 仅回放。正 T 开仓完全跟随内置 D，不接管原引擎的持仓或其反 T。
const up = '#f85149';
const down = '#3fb950';
const fmt = p => p.toFixed(3);

function meanAmount(bars, end, length) {
  let sum = 0;
  for (let i = end - length + 1; i <= end; i++) {
    const amount = bars[i]?.barTurnoverCny;
    if (i < 1 || !Number.isFinite(amount) || amount < 0) return null;
    sum += amount;
  }
  return sum / length;
}

function newHigh(bar, amount) {
  return { high: bar.price, amount, low: bar.price, probe: null };
}

// 只在闭合分钟推进。先有回撤，随后真正从低点反弹，才开始计时。
function exitReason(pos, bar, average, amount, cfg) {
  const { price, minuteIndex: t } = bar;
  if (price <= pos.stop) return ['STOP', '硬止损', '止损线 ' + fmt(pos.stop)];
  const first = pos.first;
  if (price > first.high) {
    pos.first = newHigh(bar, amount);
    return null;
  }
  first.low = Math.min(first.low, price);
  if (!first.probe &&
      first.low <= first.high * (1 - cfg.drawdownPct / 100) &&
      price >= first.low * (1 + cfg.reboundPct / 100)) {
    first.probe = { start: t, high: price, amount };
  }
  const probe = first.probe;
  if (!probe) return null;
  if (average > 0 && price < average * (1 - cfg.vwapBufferPct / 100)) {
    return ['VWAP', '二冲破黄线', '分时均价 ' + fmt(average)];
  }
  if (price >= probe.high) {
    probe.high = price;
    probe.amount = amount;
  }
  const elapsed = t - probe.start;
  const expired = elapsed >= Math.round(cfg.waitMinutes);
  const turned = cfg.sellOnTurn && probe.high >= first.high * (1 - cfg.nearPct / 100) &&
    price <= probe.high * (1 - cfg.turnPct / 100);
  if ((expired || turned) && first.amount > 0 && probe.amount !== null &&
      probe.amount <= first.amount * cfg.shrinkRatio && probe.amount < first.amount) {
    const reason = expired ? '二冲到时' : '二冲回落';
    return ['RETEST', reason, '前高 ' + fmt(first.high) + '，二冲 ' + fmt(probe.high) +
      '，两峰均额比 ' + (probe.amount / first.amount * 100).toFixed(1) + '%，已观察 ' + elapsed + ' 分钟'];
  }
  if (expired) {
    first.probe = null;
    first.low = price;
  }
  return null;
}

/** @type {import('../../docs/plugin-sdk/volpulse-plugin').VolpulsePluginV1} */
export default {
  apiVersion: 1,
  id: 'research.wolf-retest',
  name: '狼大二冲 · D 买点（仅回放）',
  version: '1.0.0',
  description: '跟随 ETF D 正 T 开仓。回撤后反弹才观察二冲，缩量未过前高看回落或到时，观察中破黄线先出。仅模拟日内 T 仓。',
  scope: ['watchlist'],
  supportsReplay: true,
  replayEntrySource: 'D',
  subscribeAlerts: 'none',
  configSchema: {
    global: [
      { key: 'drawdownPct', label: '首峰后最小回撤 (%)', type: 'number', default: 0.35, min: 0.05, max: 5, step: 0.05 },
      { key: 'reboundPct', label: '低点反弹确认 (%)', type: 'number', default: 0.3, min: 0.05, max: 5, step: 0.05 },
      { key: 'waitMinutes', label: '二冲观察时长 (分钟)', type: 'number', default: 30, min: 1, max: 120, step: 1 },
      { key: 'volumeMinutes', label: '两峰均额窗口 (分钟)', type: 'number', default: 5, min: 1, max: 15, step: 1 },
      { key: 'shrinkRatio', label: '二峰 / 首峰均额上限', type: 'number', default: 0.8, min: 0.1, max: 1, step: 0.05 },
      { key: 'sellOnTurn', label: '未到时允许近前高回落卖出', type: 'boolean', default: false },
      { key: 'nearPct', label: '提前卖出距前高上限 (%)', type: 'number', default: 0.45, min: 0, max: 3, step: 0.05 },
      { key: 'turnPct', label: '提前卖出回落确认 (%)', type: 'number', default: 0.1, min: 0.05, max: 3, step: 0.05 },
      { key: 'vwapBufferPct', label: '二冲破黄线缓冲 (%)', type: 'number', default: 0, min: 0, max: 2, step: 0.05 },
      { key: 'stopPct', label: '硬止损 (%)', type: 'number', default: 2, min: 0.1, max: 10, step: 0.1 },
      { key: 'closeMinutes', label: '收盘前结束日内 T (分钟)', type: 'number', default: 5, min: 3, max: 25, step: 1 },
      { key: 'showLines', label: '显示均价与参考线', type: 'boolean', default: true },
    ],
    perSymbol: [
      { key: 'enabled', label: '参与二冲回放', type: 'boolean', default: true },
      { key: 'stopPct', label: '单标的止损 (%)', type: 'number', default: null, nullable: true, min: 0.1, max: 10, step: 0.1 },
    ],
  },

  evaluate(ctx) {
    if (ctx.mode !== 'REPLAY' || ctx.stale || !ctx.isContinuousTrading ||
        ctx.elapsedSeconds !== 60 || ctx.minuteIndex === null || ctx.minuteIndex < 1) return {};
    if (!ctx.replayEntry) throw new Error('缺少内置买点接口，请使用支持 replayEntrySource 的回放版本');
    const signals = [], overlays = {}, badges = {};
    const cfg = ctx.config.global;
    // 与 StrategyReplay 一致，上一根收价在下一分钟标记。禁止读取标记分钟的收价作判断。
    const t = ctx.minuteIndex - 1;
    for (const stock of ctx.watchlist) {
      const { symbol, name } = stock;
      const local = ctx.config.perSymbol[symbol];
      if (stock.isIndex || local?.enabled === false) continue;
      const bars = [];
      for (const bar of stock.todaySeries) if (bar.minuteIndex <= t) bars[bar.minuteIndex] = bar;
      const bar = bars[t];
      const vwap = ctx.helpers.calcVwapSeries(stock);
      const state = ctx.state[symbol] ??= { last: -1, pos: null };
      if (t <= state.last) continue;
      if (!(bar?.price > 0)) {
        badges[symbol] = [{ text: '缺分钟', tone: 'warn' }];
        continue;
      }
      const { price } = bar;
      const amount = meanAmount(bars, t, Math.round(cfg.volumeMinutes));
      const buy = ctx.replayEntry.buys[symbol];
      let signal;
      if (state.pos) {
        // 断档时不能把断档前的候选当作连续观察，仍保留入场与风控。
        if (state.last !== t - 1) state.pos.first = newHigh(bar, amount);
        signal = exitReason(state.pos, bar, vwap[t + 1], amount, cfg);
        if (!signal && ctx.minuteIndex >= 240 - Math.round(cfg.closeMinutes)) {
          signal = ['CLOSE', '尾盘结束', '结束日内 T 观察'];
        }
        if (signal) state.pos = null;
      } else if (buy > 0) {
        const stop = buy * (1 - (local?.stopPct ?? cfg.stopPct) / 100);
        state.pos = { buy, stop, first: newHigh(bar, amount) };
        signal = ['BUY', 'D 正 T', '沿用内置 D 正 T 买点'];
      }
      state.last = t;
      if (signal) {
        const [signalKey, tag, reason] = signal;
        const entry = signalKey === 'BUY';
        const value = entry ? buy : price;
        signals.push({
          symbol, signalKey, tag, tone: entry ? 'up' : 'down', cooldownMinutes: 0,
          message: name + ' ' + fmt(value) + ' · ' + reason,
          chartMarker: { label: entry ? 'B' : 'S', price: value,
            shape: entry ? 'triangleUp' : 'triangleDown', color: entry ? up : down },
        });
      }
      const pos = state.pos;
      if (pos?.first.probe) {
        badges[symbol] = [{ text: '二冲 ' + (t - pos.first.probe.start) + 'm', tone: 'warn' }];
      } else if (!pos && ctx.replayEntry.warnings.length) {
        badges[symbol] = [{ text: '回放缺口', tone: 'warn', tooltip: ctx.replayEntry.warnings.join('，') }];
      }
      if (cfg.showLines) {
        const priceLines = pos ? [
          { id: 'buy', label: 'T 买点', value: pos.buy, color: up },
          { id: 'peak', label: '首峰', value: pos.first.high, color: '#58a6ff' },
          { id: 'stop', label: '止损', value: pos.stop, color: down },
        ] : [];
        overlays[symbol] = { lines: [{ id: 'vwap', name: '分时均价', axis: 'price', color: '#f59e0b', data: vwap }], priceLines };
      }
    }
    return { signals, overlays, badges };
  },
};
