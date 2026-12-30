# 策略日志的闭合分钟窗口

在创建 journal_inputs 后调用 `initJournalBars(db)`。同标的多个策略共享一个输入 ID。
插入输入后，在同一外层事务中调用一次 `recordJournalBars(db, inputId, bars)`，
传入引擎实际收到的完整闭合窗口（包含空数组）。写入失败由调用方回滚整个事务。

- 同一标的、交易日按输入 ID 递增写入。分钟索引严格递增，允许缺口，范围 0 到 239。
  仅保留 FusionBarPoint 的五个字段，金额缺失时保留 barTurnover 的 null。
- journal_bar_windows 标记当次确实采集过窗口。journal_bar_versions 按分钟保存
  [first_id, end_id) 版本。撤点关闭旧版本，补点从本次输入生效。回滚或重启后仍以库内版本为准。
- `readJournalBars(db, inputId)` 返回当时窗口。无标记时返回 null，已记录的空窗返回 []。
  旧输入不回填，不依赖日常清理的分时表。版本可能被后续输入共用，不能按单个输入删除其起始版本。

## 验证与交接

分支 `feat/live-strategy-journal`。运行 `npm test -- tests/storage/journalBars.test.ts`，
5 项覆盖修订、重启、隔离、回滚、边界和存储开销。每次记录执行 3 至 5 条 SQL，
批量结束旧版本和插入新版本各最多一条。每次仍需比较当前窗口，若全窗都修订则保存全部新值。

Node 24.14 内存库实测，预建 100 条输入后，初始化并重复记录测试中的相同 240 根窗口，
按 page_count × page_size 计算新增 61,440 字节（含表和索引），共 100 条标记、240 个版本。
逐帧保存完整数组的 JSON 文本合计 2,437,100 字节。此为合成样本，实际占用取决于修订频率。

接线方下一步用日志集成测试核对引擎入参和按 ID 读回的窗口。本模块测试未使用日用库或客户端。
