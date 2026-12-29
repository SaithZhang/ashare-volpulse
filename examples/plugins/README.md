# 官方单文件 JS 插件示例集（`examples/plugins/`）

本目录收录 4 个上游示例和 1 个仅供复盘的个人示例，覆盖 `ashare-volpulse` 插件系统 v1 的核心能力（ESM/CJS 双模块格式、5 种声明式配置控件、全局与单标的覆写、加密密钥、图表叠加与标注、HUD 胶囊、`09:25` 集合竞价信号、实盘告警外发、定时任务与复盘回放）。

> 完整协议与使用说明见 [`docs/PLUGIN_GUIDE.md`](../../docs/PLUGIN_GUIDE.md)，零依赖 TypeScript 类型定义见 [`docs/plugin-sdk/volpulse-plugin.d.ts`](../../docs/plugin-sdk/volpulse-plugin.d.ts)。

## 示例清单

| 文件 | 模块格式 | 实盘 | 复盘 | 演示重点 |
| --- | :---: | :---: | :---: | --- |
| [`volume-pullback.js`](volume-pullback.js) | ESM | ❌ | ✅ | 个人演示，沪深个股放量后缩量回踩，主图分时均价和 B/S 观察点 |
| [`vwap-t-trade.js`](vwap-t-trade.js) | ESM | ✅ | ✅ | 自选股分时均价线（VWAP）与上下偏离轨叠加、`perSymbol` 单股持仓成本参考线、做T低吸/高抛信号与主图 `chartMarker`、自选股 HUD 胶囊 |
| [`feishu-webhook-forwarder.js`](feishu-webhook-forwarder.js) | ESM | ✅ | ❌ | `onAlert` 订阅全系统实盘告警、`type: 'secret'` 加密保存飞书 Webhook URL、`fetch` 外发推送与 `node:fs` 写入每日本地日志 |
| [`market-auction-pulse.js`](market-auction-pulse.js) | ESM | ✅ | ✅ | `scope: ['market_total', 'indices']`、`09:25` 集合竞价信号（`allowAuctionSignals: true` + `oncePerDay: true`）、`select` / `string` / `number` / `boolean` 控件、`calcMa` 副图均线叠加与 `calcVolumePriceQuadrant` 指数胶囊 |
| [`lifecycle-schedule-report.cjs`](lifecycle-schedule-report.cjs) | CJS | ✅ | ❌ | CommonJS `module.exports` 写法、`onInit` / `onDayStart` / `onConfigChange` / `onSchedule` / `onDispose` 完整实盘生命周期、`ctx.state`（跨日重置）vs `ctx.store`（跨日保留）、定时写入 JSONL 简报到 `ctx.dataDir` |

## 放量后缩量回踩

在「复盘回放 → 策略复盘」单选「JS · 放量后缩量回踩」。默认以当前分钟成交额达到此前 5 分钟均额的 2 倍、收价突破这 5 分钟的最高收价作为放量起点。新的放量突破会重置观察窗口。

在第 3–15 分钟内，检查最近三根完整分钟。第一根收价较放量价低至少 0.5%，后两根连续回升，最后收价达到分时均价且仍低于放量价，三根均额不超过放量分钟的 50%，才标 B。14:40 起停止开新观察，每股每天最多一组。

从 B 起，收价上涨至少 1% 后从最高收价回落至少 0.5%，或收价比 B 低至少 1%，或到 14:50，标 S。只用已闭合分钟，缺行情不补成交。信号用于比较时点，价格未计成本、滑点或成交限制。

## 3 步试用任意示例

1. 打开应用 **「详情浮层 → 设置 → 插件扩展」**，点击右上角 **「+ 导入 .js 插件」**。
2. 选择本目录下的任意 `.js` / `.cjs` 文件，在零执行静态预览弹窗中审阅源码与 SHA-256 指纹后点击 **「确认信任并安装」**。
3. 展开插件卡片中的 **「配置参数」** 按需调整参数或加密密钥（支持复盘的示例可先前往 **「复盘回放 → 插件回放」** 回测历史交易日效果，再用于盘中实盘）。

> 打包分发版中，本目录位于应用安装目录的 `resources/examples/plugins/` 下，可直接通过导入文件选择器选取。
