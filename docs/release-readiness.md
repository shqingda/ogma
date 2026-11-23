# 发布准备

> 2026-11-17：当前候选见 [candidate-20261117](validation/candidate-20261117.md)（`d0269ab`，工作区干净）。`d0269ab` 之后至 `9a168b0` 的提交已在 `main` 上，尚未打入该候选包（见 [当前切片](../tasks/todo.md)），R1 前需重新打包。2026-11-12 改名后的首个候选见 [candidate-20261112](validation/candidate-20261112.md)。下文是改名前的记录，保留原名。

2026-11-08 状态。范围仍是个人自用：不公开发布，不用整体百分比表示进度。逐项缺口以 [TODO](../TODO.md) 为准；10-26 及以前的百分比、轮次和候选证据见[历史记录](history/release-readiness-through-20261026.md)。

工作区已有候选之后的补全、索引、附件与页面交互、文本读写保护及测试精简，详见[当前切片](../tasks/todo.md)。本批开发已收口，仅做受影响验证，尚未进入以下安装包；未发布或替换现有安装。

## 已验证候选

- 当前仓库的最近版本标签是 `v0.4.0`（`1cad3e0`），面向 macOS arm64。见 [0.4.0 版本说明](releases/v0.4.0.md)。
- 11-07 的本地候选提交为 `ea6fa314`，版本号为 `0.4.0`。正式 `0.3.0` 的 `hk update` 已在隔离目录切换到该候选。用 `hk sessions` 找到旧会话后，可按 ID 导出中文正文。导出后原库的 16 条事件完整保留，旧版也能用上一版启动器恢复备份副本。`v0.4.0` 的源码升级另行验证了模型设置、未发送草稿和回退。
- 空缓存 npm 安装和已安装终端的恢复验收通过。`hk` 与 `hikaro` 均可用。删除原附件后，已安装的 `hk` 仍能按标题找回会话，并导出逐字节一致的 131073 字节附件。独立包 SHA-256 为 `af7ff0f7280eaf9d195fdf4426eda3fdf93432268988eb386b60905b7b92e6c2`，npm 包为 `de87b6cc72d74166115b741e8e4d918bd878fc6d17251dab3113029551f7881d`。
- 本机的升级回退记录和附件验证分别在 `artifacts/release/bundle-upgrade-result.json`、`artifacts/release/history-export-result.json`。同目录保留 npm 包的安装报告和审计报告。R1 尚待用此 npm 包完成真实订阅验收。
- 过往性能基线为启动 p95 约 184 ms（附着约 188 ms）、输入 p95 < 2 ms、流式输出在 33 ms 预算内。本次候选未重测性能。

## 门槛

最新本地试用候选为 `3674c4b9`，包含草稿精简、图片路径/备份/预览修复和 `sessions --all` 跨项目查询，见[当前切片](../tasks/todo.md)。独立包在 `artifacts/candidates/3674c4b9/cli/hikaro-0.4.0-darwin-arm64.tar.gz`，SHA-256 为 `54f74b512b6f5549c5bcac19d922bf2712114b5959b75480b330c2dabd1fac5c`。完整检查通过 783 项测试及 26 项脚本检查；对应源 npm 包 `320fe242…4961b` 的空缓存安装、终端恢复通过。独立包内置运行环境下的默认项目隔离、跨项目 JSON 查询和按目录/ID 导出通过，证据在同目录的 `release.log`、`initial-npm-validation.json` 和 `workspace-query-result.json`。

首次打包记录的 `dirty: true` 来自临时开发依赖链接；575 个源码文件均已逐字节核对为冻结提交，见 `source-match.json`。调整依赖目录后重新打包得到不同校验值的 npm 包 `ce2c591e…bbeef`，其空缓存安装两次连接重置、一次超时，已隔离到 `unverified-npm/`，没有对应的成功安装报告，不作为试用包交付。当前独立包仍对应已验证的首次源包，未用重打包替换。源码全量检查没有重复运行。

`3674c4b9` 未重跑升级回退、真实订阅或人工终端验收。下述 `7eccec93` 的升级证据只属于该旧候选，不覆盖新包。

当前使用 2026-11-08 的候选 `7eccec93` 已包含扩展输入隔离、`sessions --json` 和会话重命名修复，并修复 Pi 嵌入入口对编辑器内部类的兼容问题。产物在 `artifacts/candidates/7eccec93/`。全量检查发现的唯一失败修复后，相关 30 项用例及 26 项脚本检查通过；独立源码安装、空缓存安装、终端恢复与独立包的中文会话查询/导出均通过。本候选也已通过官方 `0.3.0` 的实际升级和备份回退，原有 16 条事件及中文草稿保留，JSON 列表可找回旧会话并导出。报告为同目录 `bundle-upgrade-result.json`。真实账号验收仍待完成。各本地候选同为 `0.4.0`；现有更新器按版本号判断是否已安装，测试不同候选应使用独立安装目录。人工终端入口已列出七项操作，并提供无颜色重开命令。

1. 同一 SHA 的候选完成安装、升级、回退，以及一次真实账号闭环（R1：`pnpm check:install`、`pnpm check:upgrade`、`pnpm check:live-release`）。
2. F6 长任务摘要用 `pnpm check:live-summary` 单独验收，需要已登录的 xAI 订阅，会产生真实模型调用。它在隔离会话核对跨分段摘要中的约束、路径和工单，再让续接会话区分完成与待办，报告保存在 `artifacts/live-model-*/report.json`。`pnpm check:live` 只覆盖读、改、测和 diff。扩展失败恢复的验收记录见 [TODO](../TODO.md)。
3. 在真实终端里检查中文输入法候选窗、鼠标选择复制和不同终端主题（`pnpm check:ime`），需要用户操作。
4. 发布前本地运行 `pnpm ci:check`。GitHub Actions 只在明确决定发版时运行。
