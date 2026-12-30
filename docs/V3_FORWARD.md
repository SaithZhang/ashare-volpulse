# 588000 三套 V3 前向实验

分支 `feat/live-strategy-journal`，模块版本 `d7508da-1`。仅用于本地前向模拟，三套可并行观察，各自默认关闭、各有一份模拟底仓。只接受 `588000.SH`。不接主提醒、主仓、下单或券商，不读写数据库。账本负责按 run、标的、版本持久化独立状态。没有自动牛熊切换。

## 证据与口径

固定来源为 [harryzhu123/ashare-volpulse d7508da232dd51fba19e5f7d9cd163f309b2518c](https://github.com/harryzhu123/ashare-volpulse/tree/d7508da232dd51fba19e5f7d9cd163f309b2518c)。只读核对原文，没有运行上游代码。

- [strategies.json](https://github.com/harryzhu123/ashare-volpulse/blob/d7508da/docs/588000/strategies.json) 原样保存为 [参数文件](../src/main/storage/journalV3.parameters.json)，Git blob 为 `31f4690a9fe9efc23c223e30724447f43b153a25`。测试校验全部字段。阈值变动须升版。
- [backtest.py](https://github.com/harryzhu123/ashare-volpulse/blob/d7508da/docs/588000/backtest.py) 的 ordinary_signals、exit_rules、reset_position、replay 和 [abc_mutex.py](https://github.com/harryzhu123/ashare-volpulse/blob/d7508da/scripts/abc_mutex.py) 确认三组 A 参数和共用 B、C。上游 [v3Bear.ts](https://github.com/harryzhu123/ashare-volpulse/blob/d7508da/src/core/v3Bear.ts) 仅导出 Bear。本地依据 [客户端](https://github.com/harryzhu123/ashare-volpulse/blob/d7508da/src/core/fusionStrategyEngine.ts) 与 [退出规则](https://github.com/harryzhu123/ashare-volpulse/blob/d7508da/src/core/fusionPosition.ts) 独立实现同一套状态机，三套分别注入研究参数，未复用 D。
- 对照 [研究测试](https://github.com/harryzhu123/ashare-volpulse/blob/d7508da/docs/588000/test_backtest.py)、[客户端开仓](https://github.com/harryzhu123/ashare-volpulse/blob/d7508da/tests/core/fusionV3Bear.test.ts) 和 [退出测试](https://github.com/harryzhu123/ashare-volpulse/blob/d7508da/tests/core/fusionV3BearExit.test.ts)。基础、Bull 没有据此宣称上游已有对应客户端或逐笔历史收益一致。

|实验|候选|正T距离 / 动量 / 大盘|反T距离 / 动量 / 大盘|止损 / 均价确认|反T跌幅 / 回弹|移动激活 / 等待 / 回撤|
|---|---:|---|---|---|---|---|
|V3|24074|10–75 / 50 / 5|12–135 / 15 / 10|175 / 5|350 / 50|175 / 40 / 200|
|V3-BULL|2981|10–110 / 45 / 5|10–120 / 18 / 5|150 / 4|450 / 50|125 / 30 / 250|
|V3-Bear|28791|6–75 / 50 / 15|15–150 / 15 / 10|150 / 6|300 / 80|150 / 30 / 250|

价格幅度为基点，时间为交易分钟，大盘为沪深预测全天成交额相对五分钟前的变化（亿元），反 T 取反。普通正 T 信号限索引 24–209，反 T 限 29–179，沿用双向市场过滤。R 为最近 5 分钟平均成交额除以紧邻前 15 分钟平均成交额，正 T 下限 0，反 T 下限 1.35。此前十根最低 R、相对五根前增量和上限按 JSON。累计成交额用元，累计量用份，VWAP 为两者之比。成交资格、C 和缩量新高看差分份额，首根按累计份额。

B 取正式低开 [1%,2.5%) 后低于开盘价且连续两根未创新低的首次有效分钟。C 要求平开或高开，前 18 根首次下跌至少 0.625%，至多再等 5 根，低点反弹至少 0.2% 且仍低于开盘，近三根份额高于前三根且前三根为正。修复覆盖同根普通信号，仅正 T。两种修复均止损 2%，均价缓冲 20 基点、宽限 15、通常确认 5、顺向分别 5/15，二冲 45，移动止盈 50/15/150，不走午后量价退出。普通正 T 二冲 60，反 T 无二探，普通顺向确认 40。首次达基础确认且过宽限时锁定门槛，跨日保留。

## 接线与边界

- [journalV3.ts](../src/main/storage/journalV3.ts) 导出 v3Experiments、evaluateV3、cancelV3Order 和 resetV3。调用方验证交易日、时钟、新鲜度、加入时间、本机闭合证明和大盘输入，传入真实闭合索引 closedMinute、从 0 开始的 todayBars、正式 openPrice、前收及对齐的 marketContext。缺量额、缺必要窗口、缺分钟或重复倒序不补单。缺开盘价不新发单。R 不足时沿用客户端二冲开始取中性 1、后续缺值不计的规则，不补行情。数值边界用微小浮点容差。
- 只处理最新已闭合根。0 为 09:31 闭合，119 为 11:30，120 为 13:01，239 为 15:00。下一根也必须闭合才可按其收盘价模拟成交。开单只尝试同日下一根，退出等下一根可成交，买涨停、卖跌停、零量和 237/238 均不可成交，239 可成交。上游 ETF 自 2026-07-06 起执行该竞价限制，本地只面向此后的前向观察。缩量新高退出仅等到 235，独立普通退出继续排队。当日不强平，次交易日 234 触发，最早 235 成交。未收到收盘闭合根不推算成交，重启不回补错过的分钟。
- enabled 和反 T 新开权限 etfReverseEnabled 均须显式开启。关闭实验撤待开，保留退出。撤反 T 权限同样阻断待卖开，不阻断回补。每方向每天最多开一次。买入冻结，卖出减可用。重置由调用方先核实 runId、positionId 和开仓身份，再清仓位与订单，当天保留额度、冻结和次数，不计成交。无仓次日恢复一份，有仓次日按可用加冻结正常交收。仅 previousCloseBar 日期与上一持仓交收日匹配时才按参考前收折算跟踪成本。
- 前向缺口不会重演历史成交。跨缺口重置连续确认和二冲观察。这里不模拟研究脚本的资金权重、费用、复权历史、期末统计或净值，输出仅为模拟成交及状态。账本的金额展示和开关持久化由接线方负责。

## 本地验收

运行 `npm run typecheck` 和 `node_modules/.bin/vitest run tests/storage/journalV3.test.ts tests/storage/liveStrategyJournal.test.ts tests/core/fusionStrategyEngine.test.ts`。本次类型检查通过，三文件共 80 项通过，其中 [独立黄金测试](../tests/storage/journalV3.test.ts) 22 项。用合成分钟和内存库验证，未启动客户端、未使用日用库或真实交易。已核对后端传递反 T 权限，下一步由接线方核验完整调度链路。
