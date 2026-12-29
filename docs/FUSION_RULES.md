# Fusion 规则开发与回归

盘中和独立回放都调用 [FusionStrategyEngine](../src/core/fusionStrategyEngine.ts)。宿主选择并锁定 ETF 开仓参数，决定哪一分钟可评估，处理正反互斥、交收、逐快照止损、封板顺延和事件去重。回放与账本仍走原入口。

## 加一条候选规则

1. 先用真实引擎输入写正例、反例和重复轮询测试，断言事件、退出原因及持仓。只调参数时复用现有配置。
2. 在 [fusionRules.ts](../src/core/fusionRules.ts) 的 `checkFusionEntry` 中定义入场判据与首个拦截原因。退出从 `advanceFusionMinute` 分流到 [A](../src/core/fusionClassicExit.ts) 或 [D](../src/core/fusionEnhancedExit.ts)。新候选可复用现有分支或增加同签名函数。按需检查开仓、盘中极值和隔夜初始化。
3. [输入输出类型](../src/core/fusionRuleTypes.ts) 限定跟踪字段。只返回状态变更和退出原因，不修改输入、发提醒或写账本。加入全新的可选策略编号还需单独处理配置校验和选择入口。

## 必须保留的差异

- A 使用可调预设，要求前三分钟内贴线，开仓日按实时快照更新方向极值。个股只走正 T。D 采用固定参数，免贴线，按闭合分钟更新极值，另有二冲观察、缩量新高回落、移动止盈和反 T 深跌反弹。
- 标准参数下正反 T 索引 36–39 达标，40 达标均在 40 退出，40 不达标均在 45 退出。若 40 缺失或随 41 补齐但未单独评估，A 延续计数在 41 退出，D 清零重计在 45 退出。事件记录快照分钟，可能比闭合分钟晚一格。
- 已有顺延原因或实时止损时，A 仍推进分钟计数，D 跳过。两者都不能覆盖宿主已确定的原因。

## 离线检查

```sh
npm test -- tests/core/fusionStrategyEngine.test.ts tests/core/fusionRules.test.ts tests/replay/strategyReplay.test.ts tests/scripts/verifyReplay.test.ts
```

回放用例创建内存库或临时库。直接运行 `verify:replay` 必须显式指定测试库，避免默认查找应用数据。以上验证不覆盖真实盘中到达顺序、网络延迟、真实成交或 Windows 通知。

## 2026-12-29 同池基准

单独运行 `npm test -- tests/replay/etfStrategyBaseline.test.ts`。测试将[分钟样例](../tests/fixtures/strategy/2026-12-29.json)载入内存库，分别按 A、D 回放 588000.SH 和 588170.SH，逐笔核对提示分钟、方向、价格、原因和分币级结算。

- 保留前 10 个交易日两市成交额，辅助指数和 ETF 只带入昨收。当日从无隔夜 T 仓开始，沿用引擎的模拟底仓与现金。每笔 10,000 份，往返总费用按入场金额万四计提，零滑点。
- 这是用上一闭合分钟价近似提示价的反事实回放，回答同一组分钟行情分别套用两套规则会怎样。真实提醒取决于当时设置、持仓、数据到达和逐笔快照，也不证明券商成交。
- 此样例只验证与原版行为一致。判断新候选是否稳定，还需验证不同滑点和成交条件、跨行情的样本外净收益与最大回撤，单日结果不能保证盈利。
