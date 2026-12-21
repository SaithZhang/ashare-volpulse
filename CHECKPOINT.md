# macOS 本地源码部署

2026-11-26，已从上游 `main` 的 `v0.1.3`（`3100921daa6a1d4518a0e055efed13e71ee38be1`）为 Apple Silicon Mac 构建并启动桌面看板。部署记录在本地分支 `local/macos-deploy`，应用源码沿用上游版本。

## 构建与安装

构建环境为 Node.js 24.14.0、npm 11.14.1。仓库锁定的 Electron 为 45.4.1。首次从 GitHub 获取运行时时下载中断，随后通过官方 GitHub Releases API 取得同一 arm64 运行时，按 npm 包内的 SHA-256 核验后完成打包，并将运行时归入 Electron 下载缓存。

```sh
npm ci
npm run typecheck
npm test
npm run build
./node_modules/.bin/electron-builder --mac dir --arm64 --publish never -c.extraMetadata.version=0.1.3
codesign --force --deep --sign - "release/mac-arm64/A股能量看板.app"
codesign --verify --deep --strict "release/mac-arm64/A股能量看板.app"
```

本次将构建出的应用移至 `/Applications/A股能量看板.app`。下次启动运行 `open "/Applications/A股能量看板.app"`。

## 运行验收

- 类型检查、生产构建、26 个测试文件中的 130 项测试全部通过。已验证应用的 arm64 架构、0.1.3 版本和本机临时签名。
- 经 Finder 使用的系统启动入口打开应用后，已确认主进程运行、400 × 456 悬浮窗可见。
- 午休时只读查询应用 SQLite，确认 11 月 26 日五个指数各有 120 条腾讯分钟记录。下午交易时段的实时刷新待开盘验证。

## 东方财富分钟线排查

2026-11-26 午休，核对本机东财分钟线故障与现有项目的备用路径。看板的 `push2his` 请求在 TLS 握手后、收到 HTTP 响应前断开。上证指数和贵州茅台均复现。直连以及经本机代理访问 `push2his`、`push2delay`、`push2` 的 `trends2` 均失败，调整分时参数也未恢复。三个主机的根路径能返回 HTTP 404，搜索接口能返回 HTTP 200。目前没有东财侧或代理链路日志可确认断连原因。

IntradayMarketDesk 的 `/api/eastmoney` 依次尝试三个主机均失败并返回 502。本机 `/api/market/intraday` 和 `/api/amount-trends` 实测仍由腾讯提供数据。Data Gateway 的同花顺在线 1 分钟接口最多返回 6 根，QMT 分钟更新用于补充已收盘的历史数据。现有入口无法直接提供独立于腾讯的完整今昨分钟线。

本次为只读排查，运行时验证以实际请求为准。若再次评估分时备源，先验证沪深两市汇总使用的两个指数能取得今日和上一交易日的完整分钟成交额，再考虑接入。

## 海外急跌预警可行性

2026-12-06 在 `local/macos-deploy` 验证 KOSPI 与 CME 纳斯达克 100 E-mini 期货能否用于 A 股盘中提醒。现有自选行情适配器只识别沪深代码，成交额告警按 A 股时段运行。候选方案是复用桌面通知，用价格变动触发单独提醒，覆盖 A 股盘前、午休和交易时段。

- NAVER KOSPI 分钟接口 `/chart/domestic/index/KOSPI?periodType=day` 返回 12 月 4 日的分钟行情。换算为北京时间，当天首次满足 10 分钟下跌 1% 的分钟标签为 10:19，约 10:43 由涨转跌。10:19 是单日回放结果，实时到达延迟和其他交易日的误报待验证。
- 财联社 10:35 报道纳指 100 期货跌 1.05%，每经 11:27 报道跌 2%。本机 SQLite 中，10:35 创业板指较昨收跌 0.17%，13:01 跌 2.64%，收盘跌 4.48%。看板未进行过这次实时推送。
- 新浪分钟接口对应 CFD，CME 免费网页报价至少延迟 10 分钟。Yahoo Chart 本机直连 403，经本机代理可重复获取实际 CME 12 月合约 `NQZ26.CME` 的 1 分钟数据。12 月 4 日交易时段返回 1,370 根有价分钟线，缺口连续出现在北京时间 12:59–13:08。Yahoo 将该合约页面标为延迟报价。
- 东方财富 `103.NQ00Y` 可通过 `push2his` 和 `push2delay` 取到当月连续的分时数据。两条路径在上述缺口都有数据，但价格和 Yahoo 的 CME 单合约不同，许多价格不在 0.25 点的合约报价网格上。
- 本次验证了两只标的均可取数。接入前先在交易时段量 KOSPI 和 NQ 报价到达延迟，重点检查 A 股 13:00 复市附近的覆盖。功能处于评估阶段。

## 2026-12-14 本地量能 SDK

分支 `local/macos-deploy`。为其他本地和 AI 项目复用 [量能引擎](sdk/README.md)，沿用 Vite 和 TypeScript 从 `src/core/index.ts` 输出独立 ESM、类型声明和 MIT 许可。原公式、桌面安装包与 SQLite 均未修改。运行 `npm run test:sdk` 可重建 `dist/sdk`。

类型检查和 130 项测试通过。独立目录离线安装后，TypeScript 严格编译、Node 调用、午休折叠和缺失保护验证通过。IntradayMarketDesk 使用同一构建产物，12 月 14 日和 11 日各 240 个两市累计成交额与本机记录的差额均在 0.01 元以内。此次是盘后核对，分钟更新时效尚未盘中验证。下次改动核心时先重建 SDK，再核对使用方固定的版本。

## 2026-12-21 macOS 升级到 v0.2.2

在 `local/macos-deploy` 合并上游 `v0.2.2`（`454497cf1c7ab13f8c731f035d192868f71420b7`），将本机应用从 v0.1.3 升级到 v0.2.2。`src/` 与官方标签一致，未加入截图中的板块资金标记。保留本地 SDK，编译时加载仓库已有的 Node 类型以兼容新版共享声明。没有改动 IntradayMarketDesk 固定的 SDK。

- 类型检查、39 个文件的 231 项测试、生产构建、SDK 构建与严格 TypeScript 调用通过。只读回放 12 月 18 日共 241 帧，无降级，两市成交额与独立告警计算均核对通过。
- 沿用前述 arm64 构建与本机签名流程，打包时直接读取 `package.json` 的版本，省略旧的版本覆盖参数。已从 `/Applications/A股能量看板.app` 启动，确认版本、签名和悬浮窗。
- SQLite 迁移后完整性检查通过。自选及监控配置、此前 21 个交易日的分钟记录逐项校验一致。重启前后 13 个监控标的在 13:58 至 14:01 分钟记录连续，已确认腾讯源写入新分钟。未测试 Windows 和真实告警发声。

如后续需同步到 IntradayMarketDesk，先核对其固定版本与新版可空分钟增量的兼容性。
