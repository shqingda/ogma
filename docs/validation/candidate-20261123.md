# 候选包 2026-11-23（G6–G20 之后）

- 源码提交：`29de242`（`fix(release): press Ctrl+D twice in the installed recovery check`），打包时工作区干净（`dirty: false`）。产品改动在父提交 `1c76447`（第二批缺口 G6–G20），之前的体验改动与第一批缺口也都在内。替换 [2026-11-17 候选](candidate-20261117.md)（`d0269ab`）。
- 产物：`artifacts/release/ogma-0.4.0-darwin-arm64.tgz`，macOS arm64，Node v26.13.1。
  - SHA-256 `558c6c2a5c4770e8238c9725a2e655a06542ea368c85f097e737e659e6e28382`
  - 压缩 8,279,705 字节，解压 25,290,653 字节。
  - 空缓存安装后 `node_modules` 为 85,300 KiB。
  - 同目录有 `.sha256`、`.audit.json`、`.validation.json`。调试 map 在 `artifacts/release/debug/ogma-0.4.0-darwin-arm64.debug.tgz`（SHA-256 `0fd28108f0b815ec09c2426b891d22450b39b8e559b97b3f084983348dffe815`）。

## 检查结果

| 检查                                                              | 结果                                                                                                                    |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `pnpm release:pack`（含 `pnpm ci:check` 与 `pnpm check:release`） | 通过：176 个测试文件、1131 项测试，26 项脚本检查；`check:release` 15 项：空缓存 npm 安装、校验值、`ogma`/`og`、恢复验收 |
| `pnpm check:install`                                              | 通过：隔离目录源码安装、类型检查、构建、TUI 启动与正常退出                                                              |
| `pnpm check:upgrade HEAD`                                         | 通过：同提交的历史、模型、草稿保留，备份后旧构建可继续使用                                                              |

依赖审计通过发布门槛（无 high/critical）。安装包里的 node-forge 1.4.2 仍有既有 low/moderate 通报（经 `@anthropic-ai/sandbox-runtime`），门禁不拦截这一档。

## 说明

- 第一次打包（源码 `1c76447`）在 `check:release` 的恢复验收超时（`Installed recovery timeout: TUI exit`）。原因：`f86a688` 起带草稿的 Ctrl+D 要按两次（草稿保留），检查脚本只按一次，安装后的 TUI 不退出。`29de242` 改为按两次，与 PTY 测试一致。`f86a688` 晚于上一候选 `d0269ab`，其间没有打过包，所以没有暴露。
- npm 提示 `ogma` 的 `postinstall` 尚未列入 install-scripts 允许名单。随后的原生助手、node-pty 启动和恢复检查仍然通过。
- 升级检查从 `29de242` 构建旧版本，再打开当前构建。两边是同一提交，验证的是同版本数据保留和备份回退。
- 本次未重测性能，未运行 `bench:*`。
- 未验证：真实模型下的 `web_fetch`、图片与 PDF 读取、LSP 诊断、子 agent 角色；在 Zed 中使用 `ogma --acp`。
- 仍需用户本人用此包完成真实账号闭环（R1）：Kimi Code 登录，模型刷新，原生 PTC、回退与预算的真实调用。不得实测 Claude、Gemini。
