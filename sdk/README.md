# @ashare/volpulse-core

从 ashare-volpulse 仓库运行 `npm ci` 和 `npm run build:sdk`。在调用项目执行
`npm install /path/to/ashare-volpulse/dist/sdk`，或直接导入该目录的 `index.mjs`。
ESM 自带类型声明，运行时无第三方依赖，不启动 Electron，不读数据库，不发网络请求。
TypeScript 项目需加载 `@types/node`，因为 v0.2.2 的共享声明使用了 `NodeJS.Platform`。如果调用方显式指定了 `compilerOptions.types`，请加入 `"node"`。

```js
import { evaluateEnergy, upstreamMinuteLabelToIndex } from '@ashare/volpulse-core';

// 示例数据。输入是同一标的、同一来源、两个相邻交易日的累计人民币元。
const point = (label, cumTurnover) => ({ minuteIndex: upstreamMinuteLabelToIndex(label), cumTurnover });
const result = evaluateEnergy({
  todaySeries: [point('09:31', 12500)],
  prevSeries: [point('09:31', 10000)],
  minuteIndex: 0,
});
console.log(result.cumRatioPct, result.volumeState); // 25 EXPANDING
```

- 先按交易日和数据源分组，校验累计额单调且每分钟唯一。丢弃未来时间、空值和索引为 null 的点，不补零。分钟增量需先累加，累计值包括竞价。时间为北京时间，闭合标签 09:31、11:30、13:01、15:00 分别对应 0、119、120、239。09:30 竞价与 13:00 重复锚点不单列。
- `aggregateMarketTotalSeries(sh, sz)` 只传同一天的 000001.SH 和 399106.SZ，按分钟内连接。检查 degraded 和缺失分钟数组。相同接口也适用于单个证券的量能计算，单个证券直接传自己的累计序列给 evaluateEnergy。
- `evaluateEnergySeries` 计算整条曲线。默认窗口 5 分钟，windowMultiple 为倍数，slope 为百分点/分钟。缺同期或分母无效时相关比较为 null。预测模板用 `buildPredictionProfile`，只传评估日前完整的 240 分钟历史。
- `AlertEngine` 由调用方按监控会话持有实例并按时间顺序调用 evaluate，降级数据传 degraded=true。返回事件和冷却状态，不派发通知或交易。
