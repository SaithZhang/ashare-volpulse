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
