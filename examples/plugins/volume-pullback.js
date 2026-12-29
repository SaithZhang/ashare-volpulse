// 仅回放。所有价格取已完成分钟的收价，量能用单分钟成交额，信号不代表成交。
const stockCode = /^(?:(?:600|601|603|605|688|689)\d{3}\.SH|(?:000|001|002|003|300|301|302)\d{3}\.SZ)$/;
const meanAmount = (bars) => bars.reduce((sum, b) => sum + b.barTurnoverCny, 0) / bars.length;

/** @type {import('../../docs/plugin-sdk/volpulse-plugin').VolpulsePluginV1} */
export default {
  apiVersion: 1,
  id: 'demo.volume-pullback',
  name: '放量后缩量回踩',
  version: '1.0.0',
  description: '仅复盘沪深个股。放量突破后等缩量回踩、连续两分钟回升并站上分时均价，标 B。涨 1% 后回撤 0.5%、跌 1% 或 14:50 标 S。每股每日最多一组观察信号。',
  scope: ['watchlist'],
  supportsReplay: true,
  subscribeAlerts: 'none',
  configSchema: {
    global: [
      { key: 'surge', label: '放量下限（前 5 分钟均额倍数）', type: 'number', default: 2, min: 1, max: 10, step: 0.1 },
      { key: 'shrink', label: '回踩 3 分钟均额上限（放量分钟的 %）', type: 'number', default: 50, min: 1, max: 100, step: 1 },
    ],
  },

  evaluate(ctx) {
    if (ctx.mode !== 'REPLAY' || ctx.stale || ctx.elapsedSeconds !== 60) return {};
    const signals = [];
    const overlays = {};
    const minute = ctx.minuteIndex;
    for (const stock of ctx.watchlist) {
      const { symbol, name, todaySeries } = stock;
      if (stock.isIndex || !stockCode.test(symbol)) continue;
      const vwap = ctx.helpers.calcVwapSeries(stock);
      overlays[symbol] = {
        lines: [{ id: 'vwap', name: '分时均价', axis: 'price', color: '#f5b84b', data: vwap }],
      };
      if (!ctx.isContinuousTrading || minute === null || minute < 6) continue;
      const state = (ctx.state[symbol] ??= {});
      const bar = todaySeries.at(-1);
      if (state.done || bar?.minuteIndex !== minute || !(bar.price > 0)) continue;
      const price = bar.price;

      if (state.entry) {
        state.peak = Math.max(state.peak, price);
        const stop = price <= state.entry * 0.99;
        const trail = state.peak >= state.entry * 1.01 && price <= state.peak * 0.995;
        if (!stop && !trail && minute < 230) continue; // 14:50
        const reason = stop ? '较 B 下跌至少 1%' : trail ? '冲高后回落至少 0.5%' : '尾盘结束观察';
        signals.push({
          symbol, signalKey: 'PULLBACK_SELL', tag: '退出观察', tone: 'down',
          message: `${name} ${price.toFixed(2)}，${reason}。B ${state.entry.toFixed(2)}，期间最高分钟收价 ${state.peak.toFixed(2)}`,
          chartMarker: { label: 'S', shape: 'triangleDown', color: '#3fb950', price },
        });
        state.done = true;
        continue;
      }

      // 不用 09:30 混合分钟。缺口或无效成交额使前一次放量失效。
      if (minute >= 220) continue; // 14:40 起不再发 B
      const bars = todaySeries.slice(-6);
      if (bars.length !== 6 || bars.some((b, i) =>
        b.minuteIndex !== minute - 5 + i || !(b.price > 0) || !(b.barTurnoverCny > 0)
      )) {
        state.surge = null;
        continue;
      }
      const prior = bars.slice(0, 5);
      const multiple = bar.barTurnoverCny / meanAmount(prior);
      if (multiple >= Number(ctx.config.global.surge) && prior.every((b) => price > b.price)) {
        state.surge = { bar, multiple };
        continue;
      }
      const surge = state.surge;
      if (!surge || minute - surge.bar.minuteIndex < 3 || minute - surge.bar.minuteIndex > 15) continue;
      const [low, bounce] = bars.slice(-3);
      const average = vwap[ctx.slotIndex];
      const pct = 100 * meanAmount(bars.slice(-3)) / surge.bar.barTurnoverCny;
      if (low.price > surge.bar.price * 0.995 || !(low.price < bounce.price && bounce.price < price) ||
          !(average > 0 && price >= average && price < surge.bar.price) || pct > Number(ctx.config.global.shrink)) continue;

      signals.push({
        symbol, signalKey: 'PULLBACK_BUY', tag: '回踩企稳', tone: 'up',
        message: `${name} ${price.toFixed(2)}，${surge.bar.minuteLabel} 放量 ${surge.multiple.toFixed(2)} 倍，近 3 分钟均额缩至其 ${pct.toFixed(1)}%。回踩 ${low.price.toFixed(2)} 后连升两分钟，均价 ${average.toFixed(2)}`,
        chartMarker: { label: 'B', shape: 'triangleUp', color: '#f85149', price },
      });
      state.entry = state.peak = price;
    }
    return { signals, overlays };
  },
};
