# 候选包 2026-11-12（改名为 Ogma 后的首个候选）

- 源码提交：`b675fc1`（`feat: rename Hikaro to Ogma with a blue identity`），打包时工作区干净（`dirty: false`）。
- 产物：`artifacts/release/ogma-0.4.0-darwin-arm64.tgz`，macOS arm64，Node v26.13.0。
  - SHA-256 `3ee79192ecc4bda9507e5ba796efd5e095b8488c23a13cfe287cddf18ced826e`
  - 压缩 8,079,131 字节，解压 24,160,037 字节。
  - 同目录有 `.sha256`、`.audit.json`、`.validation.json`。

## 检查结果

| 检查                                                               | 结果                                                                                                           |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `pnpm release:pack`（含 `pnpm ci:check`）                          | 通过：136 个测试文件、754 项测试，26 项脚本检查                                                                |
| `pnpm check:release artifacts/release/ogma-0.4.0-darwin-arm64.tgz` | 通过：空缓存 npm 安装、校验值、`ogma`/`og` 入口、恢复验收。第一次运行遇到 npm 网络中断（ECONNRESET），重跑通过 |
| `pnpm check:install`                                               | 通过：隔离目录源码安装、类型检查、构建、TUI 启动与正常退出                                                     |
| `pnpm check:upgrade HEAD`                                          | 通过：同版本的历史、模型、草稿保留，备份后旧构建可继续使用                                                     |

## 说明

- 改名不做数据迁移（`~/.ogma` 从头开始），所以不再验证从改名前版本（`v0.4.0` 及更早的 hikaro）升级；升级检查只能从改名后的提交起跑。`check:upgrade` 脚本按新包名构建旧版本，对改名前的提交不适用。
- 本次未重测性能，基线见 [baseline-20261111](baseline-20261111.md)。
- 仍需用户本人完成：用此包做真实账号闭环（R1）、`pnpm check:live-summary`（F6）、`pnpm check:ime`（人工终端）。
