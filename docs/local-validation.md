# 本地预检与发版边界

GitHub Actions 仅在用户明确确定发版时执行；日常检查在本地运行。打包同样只在发版到 GitHub Release 时进行（2026-11-23 决定）：日常提交和 R1 验收不运行 `release:pack`、`release:cli`、`check:install`、`check:upgrade`。

## 命令

- `pnpm ci:check`：CLI 类型检查、构建、应用测试和发布脚本测试。

- `pnpm release:pack`：完整预检、macOS arm64 候选打包与审计、隔离安装和已有恢复检查。
- `pnpm release:cli`：同上，再复用已检查的候选生成独立 CLI 分发包；命令本身不发布。

## 证据范围

每个交付包记录源码 SHA、未提交改动、SHA-256、预检结果与待测事项。源码未变且已有完整通过记录时，同一轮编排可直接继续底层打包，不重复检查；修改源码后重新验证受影响项并在下一次交付前完成完整预检。
