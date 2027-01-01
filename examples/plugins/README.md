# 官方单文件 JS 插件示例集（`examples/plugins/`）

本目录收录 5 个上游示例和 2 个仅供复盘的个人示例，覆盖 `ashare-volpulse` 插件系统 v1 的核心能力（ESM/CJS 双模块格式、5 种声明式配置控件、全局与单标的覆写、加密密钥、大盘 5 日/10 日多日基线消费、图表叠加与标注、HUD 胶囊、`09:25` 集合竞价信号、实盘告警外发、定时任务与复盘回放）。

> 完整协议与使用说明见 [`docs/PLUGIN_GUIDE.md`](../../docs/PLUGIN_GUIDE.md)，零依赖 TypeScript 类型定义见 [`docs/plugin-sdk/volpulse-plugin.d.ts`](../../docs/plugin-sdk/volpulse-plugin.d.ts)。

## 示例清单

| 文件 | 模块格式 | 实盘 | 复盘 | 演示重点 |
| --- | :---: | :---: | :---: | --- |
| [`wolf-retest.js`](wolf-retest.js) | ESM | ❌ | ✅ | 沿用 ETF D 正 T 买点，可调二冲缩量、黄线和日内退出条件 |
| [`volume-pullback.js`](volume-pullback.js) | ESM | ❌ | ✅ | 个人演示，沪深个股放量后缩量回踩，主图分时均价和 B/S 观察点 |
| [`vwap-t-trade.js`](vwap-t-trade.js) | ESM | ✅ | ✅ | 自选股分时均价线（VWAP）与上下偏离轨叠加、`perSymbol` 单股持仓成本参考线、做T低吸/高抛信号与主图 `chartMarker`、自选股 HUD 胶囊 |
| [`feishu-webhook-forwarder.js`](feishu-webhook-forwarder.js) | ESM | ✅ | ❌ | `onAlert` 订阅全系统实盘告警、`type: 'secret'` 加密保存飞书 Webhook URL、`fetch` 外发推送与 `node:fs` 写入每日本地日志 |
| [`market-auction-pulse.js`](market-auction-pulse.js) | ESM | ✅ | ✅ | `scope: ['market_total', 'indices']`、`09:25` 集合竞价信号（`allowAuctionSignals: true` + `oncePerDay: true`）、`select` / `string` / `number` / `boolean` 控件、`calcMa` 副图均线叠加与 `calcVolumePriceQuadrant` 指数胶囊 |
| [`lifecycle-schedule-report.cjs`](lifecycle-schedule-report.cjs) | CJS | ✅ | ❌ | CommonJS `module.exports` 写法、`onInit` / `onDayStart` / `onConfigChange` / `onSchedule` / `onDispose` 完整实盘生命周期、`ctx.state`（跨日重置）vs `ctx.store`（跨日保留）、定时写入 JSONL 简报到 `ctx.dataDir` |
| [`etf-fusion-t-trade.js`](etf-fusion-t-trade.js) | ESM | ✅ | ✅ | 精确对齐 `fusion-12.28` 互斥做 T（ETF 正 T `#4249` + 反 T `#258665` + 低开修复 `#15470` + 个股 `#4249`）与 `same_freq` 预设，消费 SDK 两市 5 日基线与 10 日预测模板，支持实盘跨日持仓持久化与单日复盘 |

## 狼大二冲 · D 买点

需要支持 `replayEntrySource` 的宿主。在「复盘回放」选择「狼大二冲 · D 买点（仅回放）」，展开插件回放调参数。只在回放中运行，勿将试验参数应用到实盘。可在多策略对照里同时查看 ETF D。D 独立追踪原有的隔夜仓、正反 T 互斥和开仓限制，插件只取 D 的正 T 新开仓。自行提前卖出不会解锁 D 的下一次买点。

依据狼大 8 月 4 日的二冲半小时和破黄线说明，以及 [12 月 24 日的时间、量与前高条件](https://bbs.nga.cn/read.php?pid=891826473&tid=47288722) 设计。下列阈值和计时起点均为可调整的研究假设。

1. 买入后跟踪最高分钟收价。从高点回撤至少 0.35%，再从低点反弹至少 0.30% 才开始观察。按交易分钟计时，午休不计。创新高重置，平高仍属未突破。
2. 观察期内首次闭合分钟低于分时均价就卖，跌破缓冲默认 0%。满 30 分钟仍未突破且二峰前 5 分钟均额（含峰值分钟）不超过首峰的 80% 时卖出。缺成交额不判缩量，未缩量则结束本次观察。
3. 可打开「未到时允许近前高回落卖出」。二峰距前高不超过 0.45%，缩量且从二峰回落至少 0.10% 即卖。默认关闭。
4. 另设 2% 硬止损与收盘前 5 分钟结束日内 T。每只标的可单独停用或覆写止损。B/S 与内置策略一样，在下一分钟标记刚闭合的分钟价格，均为模拟信号。

## 放量后缩量回踩

在「复盘回放 → 策略复盘」单选「JS · 放量后缩量回踩」。默认以当前分钟成交额达到此前 5 分钟均额的 2 倍、收价突破这 5 分钟的最高收价作为放量起点。新的放量突破会重置观察窗口。

在第 3–15 分钟内，检查最近三根完整分钟。第一根收价较放量价低至少 0.5%，后两根连续回升，最后收价达到分时均价且仍低于放量价，三根均额不超过放量分钟的 50%，才标 B。14:40 起停止开新观察，每股每天最多一组。

从 B 起，收价上涨至少 1% 后从最高收价回落至少 0.5%，或收价比 B 低至少 1%，或到 14:50，标 S。只用已闭合分钟，缺行情不补成交。信号用于比较时点，价格未计成本、滑点或成交限制。

## 3 步试用任意示例

1. 打开应用 **「详情浮层 → 设置 → 插件扩展」**，点击右上角 **「+ 导入 .js 插件」**。
2. 选择本目录下的任意 `.js` / `.cjs` 文件，在零执行静态预览弹窗中审阅源码与 SHA-256 指纹后点击 **「确认信任并安装」**。
3. 展开插件卡片中的 **「配置参数」** 按需调整参数或加密密钥（支持复盘的示例可先前往 **「复盘回放 → 插件回放」** 回测历史交易日效果，再用于盘中实盘）。

> 打包分发版中，本目录位于应用安装目录的 `resources/examples/plugins/` 下，可直接通过导入文件选择器选取。
