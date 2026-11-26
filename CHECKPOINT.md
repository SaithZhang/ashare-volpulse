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
