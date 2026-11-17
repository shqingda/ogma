# 候选包 2026-11-17（M1–M4 之后）

- 源码提交：`d0269ab`（`docs: record that the 0.4.0 pack was dirty`），打包时工作区干净（`dirty: false`）。产品改动在父提交 `ce4869b`（插件市场、会话懒加载、普通模式会话回收、索引上限）。`d0269ab` 只补交接记录，用来去掉未提交改动。同日更早的 `ce4869b` 包因 `tasks/todo.md` 未提交而 `dirty: true`，已被本包替换。
- 产物：`artifacts/release/ogma-0.4.0-darwin-arm64.tgz`，macOS arm64，Node v26.13.1。
  - SHA-256 `8b0d66f7b420da767c237f8dc4a3bf162ad337a10e9492473b34cddbb2b7011a`
  - 压缩 8,127,789 字节，解压 24,852,863 字节。
  - 空缓存安装后 `node_modules` 为 84,428 KiB。
  - 同目录有 `.sha256`、`.audit.json`、`.validation.json`。调试 map 在 `artifacts/release/debug/ogma-0.4.0-darwin-arm64.debug.tgz`（SHA-256 `e8e292b1ae37cd8d1ab7e1fcb738a0ce7ee631d4d8ed6766479941f9099eae58`）。

## 检查结果

| 检查                                                              | 结果                                                                                             |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `pnpm release:pack`（含 `pnpm ci:check` 与 `pnpm check:release`） | 通过：164 个测试文件、1055 项测试，26 项脚本检查；空缓存 npm 安装、校验值、`ogma`/`og`、恢复验收 |
| `pnpm check:install`                                              | 通过：隔离目录源码安装、类型检查、构建、TUI 启动与正常退出                                       |
| `pnpm check:upgrade HEAD`                                         | 通过：同提交的历史、模型、草稿保留，备份后旧构建可继续使用                                       |

依赖审计通过发布门槛（无 high/critical）。安装包里的 node-forge 1.4.2 仍有既有 low/moderate 通报，门禁不拦截这一档。

## 说明

- `pnpm release:pack` 在打包后接着跑了 `check:release`，结果已计入上表。
- npm 提示 `ogma` 的 `postinstall` 尚未列入 install-scripts 允许名单。随后的原生助手、node-pty 启动和恢复检查仍然通过。
- 升级检查从 `d0269ab` 构建旧版本，再打开当前构建。两边是同一提交，验证的是同版本数据保留和备份回退。
- 本次未重测性能。2026-11-16 源码测量的启动 p95 为 210 ms，超过 200 ms 参考线，与 D7/D8 相同；参考值不是门槛。基线见 [baseline-20261111](baseline-20261111.md)。
- `check:live-summary`（F6）已于 2026-11-16 用 xAI grok-4.7 在源码上通过，本次未对安装包重跑。`check:ime` 已于 2026-11-15 由用户验收，本次未重跑。
- 仍需用户本人用此包完成真实账号闭环（R1）：Kimi Code、GitHub Copilot 登录，模型刷新，原生 PTC、回退与预算的真实调用。不得实测 Claude、Gemini。
- 此包不含其后的附着模式会话回收（M4b）。https 远程插件索引和附着模式 `/market` 没有在真实环境里验证。
