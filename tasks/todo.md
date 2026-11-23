# 当前切片

## 2026-11-22 · 缺口补齐第一批

计划经用户批准（TODO.md「对比主流 agent 的缺口」，决定见 PLAN.md 2026-11-22）。G1–G5 与初版两档斜杠补全已提交推送为 `85b33a3`；验证结果记在 TODO.md「第一批验证」。

- [x] G5 过期文档：`README.md`、`PRODUCT.md`。
- [x] G2 指令文件分层：`packages/tools/src/index.ts`（`loadInstructions` 加 `home`）、新文件 `packages/tools/src/repository.ts`；测试 `tests/resource-management.test.ts` 新增 3 项。
- [x] G3 沙箱例外：新文件 `packages/tools/src/sandbox-policy.ts`；`process.ts`、`terminal.ts`、`sandbox-runner.mjs`、Runtime 配置解析、普通模式 `/status`；测试 `tests/sandbox-policy.test.ts`（3 项）、`tests/sandbox.test.ts` 新增 2 项。
- [x] G1 系统提示词：`Runtime.environmentInstructions`；测试 `tests/runtime-lifecycle.test.ts` 新增 1 项。
- [x] G4 Attention bell：`packages/tui/src/index.ts`（`ring()`、`openApproval`）、`general-settings.ts`；测试 `tests/tui-interactions.test.ts` 新增 2 项。

与计划不同的地方：

- `git_status`、`git_diff` 不传沙箱例外：它们关闭了 Git 配置，不需要更多路径。
- 附着模式 `/status` 不显示例外：它只显示连接快照，加字段要改协议。
- 新增：允许域名时开放 `/etc` 符号链接与 `/private/etc/ssl`。否则 `curl` 读不到证书（本机实测）。
- 新增：拒绝路径包含工作区时跳过（首轮全量 PTY 失败暴露）。

补充（用户决定，2026-11-22）：斜杠补全分两档，并在 `216dde0` 进一步精简与补齐参数选项；`9a168b0` 清理过期依赖覆盖。

- [x] 只输入 `/` 时只列常用命令；16 个低频命令（`packages/tui/src/commands.ts` 的 `typedOnly`：`resume`、`delete`、`rename`、`close`、`plugin-stop`、`attach`、`paste-image`、`context-window`、`thinking`、`speed`、`storage`、`tools`、`older`、`newer`、`latest`、`read`）在输入前缀后才参与匹配；Ctrl+P、`/help` 仍列全部；`hiddenFromCompletion` 为 5 个（`login`、`logout`、`exit`、`steer`、`questions`）。过滤在 `FileAutocompleteProvider`（Ogma 层），移植自 pi-tui 的 `CombinedAutocompleteProvider` 不变，录音对照不受影响。测试 `tests/tui-command-completion.test.ts` 新增用例。
- [x] `216dde0`：移除 `/follow`（改为在 `/settings` 切换运行中 Enter 是插话还是排队，状态栏显示 `Enter: steer` 或 `Enter: queue`）；为 `/plan`、`/tasks`、`/context-window`、`/thinking`、`/speed`、`/permissions`、`/market` 增加参数选项补全（`options` + `getArgumentCompletions`），`packages/tui/src/editor/editor.ts` 在选中斜杠命令或命令后输入空格时自动触发选项补全。
- [x] `9a168b0`：从 `pnpm-workspace.yaml` 与 `pnpm-lock.yaml` 移除过期的 `undici` overrides。

## 2026-11-23 · 缺口补齐第二批（`1c76447`）

用户要求一次做完 G6–G20。逐项实现与测试记在 TODO.md「第二批」。与计划不同的地方：

- `/older`、`/newer`、`/latest` 从 `typedOnly` 移到 `hiddenFromCompletion`：滚动已能翻页，补全里不再列出；键入全名仍可用。
- ACP 不提供 `session/load`，也不连接客户端传来的 MCP 服务器；Ogma 只用自己 `config.json` 里的服务器。
- PDF 文本用 macOS 自带的 PDFKit（经 `/usr/bin/osascript`），没有新增第三方库。
- LSP 启动审批单独成项（`lsp_start`），不借用 `write_file` 的审批。

## 2026-11-23 · 当前状态

main 最新代码提交为 `29de242`；`f86a688` 交付体验与性能计划（阶段 0–8，见 TODO.md「体验与性能（2026-11-21 起）」），其后提交补齐了计划外三项、第一批与第二批缺口、斜杠补全、工作区配置清理、提示跳转修复与发布检查修正。

候选之后的提交（均不在 `d0269ab` 候选包内）：

- `bb87a65` 附着模式回收隐藏会话（M4b）。
- `f47aabf` 输入框、错误显示、状态栏与模型选择界面打磨。
- `358a5d3` 移除 GitHub Copilot，精简模型目录，流式 Markdown 延后确定稳定边界。
- `74bac2b` 更新运行时、Markdown 与测试工具依赖。
- `7e23ee6` 测试改为匹配当前设置、模型与错误界面。
- `f86a688` 体验与性能：两步退出、会话内授权、macOS 键位、反馈、运行中不阻塞、可发现性、低色彩终端、`bench:ux`。
- `8f2a9a6` 错误行随历史读回、运行中 `/changes` 只读查看、运行中退出确认面板。
- `85b33a3` 第一批缺口补齐（G1–G5）：环境系统提示词、指令文件分层、沙箱例外、Attention bell、两档斜杠补全与文档更新。
- `216dde0` 精简斜杠命令（移除 `/follow`、更新 `hiddenFromCompletion`/`typedOnly`）、新增命令参数选项补全、状态栏显示 `Enter: steer` / `Enter: queue`。
- `9a168b0` 移除 `pnpm-workspace.yaml` 与 `pnpm-lock.yaml` 中过期的 `undici` overrides。
- `409ff00` 用户消息首行带提示标记，Alt+↑/↓ 与 Ctrl+↑/↓ 恢复跳转（U9）；README 写明 Mac 键位、Terminal.app 键位映射与沙箱只限读写。
- `1c76447` 第二批缺口补齐（G6–G20）。
- `29de242` 发布恢复验收改为按两次 Ctrl+D（`f86a688` 起带草稿要按两次）。
- 未提交（2026-11-23）：node-forge 1.4.4（重新生成发行文件证明）、pnpm 12.21.0、发版工作流的 `actions/download-artifact` v8.0.2；删除 `check.yml`、`docs/validation` 原始数据（`baseline-20261111/` 除外）与 `.gitignore` 过期条目；README 界面说明改为当前布局；按用户决定删除 `brand/archive` 与 `docs/history`。

下一步：

1. （已完成，2026-11-23）体验改动与 G1–G4 验收：Agent 用 PTY 代测，结果见 TODO.md 体验人工验收与 V4；发现的提示跳转缺陷已在 `409ff00` 修复。
2. 用户用源码构建做 R1 真实账号验收：Kimi Code 登录、模型刷新、原生 PTC、回退与预算的真实调用。不打候选包；只有发版到 GitHub Release 时才打包。

已知波动：`bench:stream:check` 在本机贴着 33 ms 线，HEAD 同样时过时不过；`bench:ux:check` 的普通模式 Ctrl+O p95 偶尔是两帧（约 25 ms，上限 19 ms），p50 与基线相同，是否退化未确认。

## 2026-11-16 · 交接（已收口，历史记录）

main 最新提交 `3fd28fa`，已推送。工作区有 M1–M4 的未提交改动。

本轮已完成（均已提交推送）：

- `51a0d75` 原生 PTC、持久花费账本与日/月上限、跨 provider 回退、`/worktree`、减少动画模式。
- `6db8a44` `read_file` 末尾说明文件是否结束；`pnpm check:live-summary` 用 xAI grok-4.7 通过（F6）。
- `ba1cb7c` Kimi Code 与 GitHub Copilot 订阅登录、模型刷新（C6b、C7c），离线测试 10 项。GitHub Copilot 已于 `358a5d3` 移除。

M1–M4 已完成，未提交（详见 TODO「暂缓增强」）：

1. M1 插件市场 `/market`：索引由用户在 `market.indexes` 列出（https 或本地文件），skill 按固定 tag/commit 从 git 安装，MCP 写入 `mcpServers`。新文件 `packages/runtime/src/market.ts`，RPC `resources.market`。
2. M2 会话懒加载：`packages/tui/src/index.ts` 的 `TranscriptScroll`（滚到顶部回调、`keepPosition`）与 `OgmaView.loadOlderAbove`。
3. M3 Codebase 索引扩展：`packages/tools/src/indexer.ts` 上限常量，`packages/storage/src/worker.mjs` 向量缓存。默认仍关闭。
4. M4 多会话回收：`packages/cli/src/session-workspace.ts` 的 `reclaim`（5 分钟，`OGMA_SESSION_RECLAIM_MS`），`OgmaView.releaseTranscript`；只在普通模式启用（handle 有 `reload`/`canReclaim`）。附着模式切回后显示为空，已停用，原因未确认（TODO M4b）。PTY 实测：`tests/session-lazy-reclaim-pty.test.ts`。

2026-11-16 全量验证通过（1053 项测试、基准）。之后又改了：插件市场克隆重试、附着模式停用回收、`OGMA_SESSION_RECLAIM_MS`、新增 PTY 测试 `tests/session-lazy-reclaim-pty.test.ts`（单独运行 2 项通过）。2026-11-17 全量重跑通过：类型检查、构建、164 个文件 1055 项测试、脚本检查。

### 改动明细（未提交，21 个已跟踪文件 + 4 个新文件）

M1 插件市场 `/market`
- `packages/runtime/src/market.ts`（新）：`Market` 类。`market.indexes`（config.json，最多 20 个）列出索引，https 用 `fetch`（可注入，测试用假 fetch），本地路径直接读，http 拒绝，单个索引最大 4 MiB，无效条目跳过并报告。条目格式：skill `{name, kind:"skill", version, description, source:{git, ref, path}}`；mcp `{name, kind:"mcp", version, description, server:{command,args,env}|{url}}`。`ref` 只允许字母数字和 `._/-`，不能以 `-` 开头。
- 安装 skill：`git -c protocol.ext.allow=never clone --no-checkout -- URL` 到 `~/.ogma/market/skills/NAME@VERSION.partial`（失败重试两次），`checkout REF`，检查子路径不越出仓库且有 SKILL.md，改名为正式目录；写入 `resources.skills`（`{path, trusted:true}`），删除旧版本目录。安装 MCP：写入 `mcpServers[NAME]`，需重启主进程。记录写 `~/.ogma/market/installed.json`。`remove` 撤销配置并删目录。
- 接线：`Runtime.market()`（安装/卸载前检查无运行任务）；RPC `resources.market`（`rpc-configuration.ts`、`rpc.ts` 分发与共享主进程拒绝列表、`protocol/contracts.ts`）；命令注册 `tui/src/commands.ts`；`tui/src/resources.ts` 的 `marketCommand`（`QUERY` 搜索、`install NAME --trusted`、`remove NAME`、`list`）；普通模式 `native-tui.ts` case `market`，附着模式 `attached-tui.ts` 转到 `attached-navigation.ts`。
- 测试 `tests/market.test.ts` 4 项：固定 tag 安装、升级到 v2 替换旧目录、卸载；MCP 写入保留其他配置；坏 ref 与越界路径不留文件；https 索引走注入的 fetch、http 报错。

M2 会话懒加载（`packages/tui/src/index.ts`）
- `TranscriptScroll`：新增 `onReachTop` 回调（滚动位置为 0 且内容高于视口时触发）和 `keepPosition()`（下次布局按新增高度下移 scrollTop，视图不跳）。
- `OgmaView.loadOlderAbove()`：调用 `onHistory("older")`，把旧页消息渲染在现有内容前面；总数超过 `MAX_VISIBLE_ITEMS`（40）时从底部删掉，并设 `hasNewer`。运行中（busy）不加载。原有 Ctrl+P Read earlier（整页替换）保留。普通/附着两边的 `history()` 都用上一次返回页的首条 seq 作为游标，连续向上可用。
- 测试：`tui-interactions.test.ts` 新增 1 项（位置保持 scrollTop 0→100、无更多时不再请求）；PTY 测试见下。

M3 Codebase 索引扩展（默认仍关闭，`index.enabled`）
- `packages/tools/src/indexer.ts`：`INDEX_MAX_FILES=2000`、`INDEX_MAX_CHUNKS=10000`（原 500/2000）。
- `packages/storage/src/worker.mjs`：`vectorCache`（按 workspace+model，最多 4 组）缓存解析后的向量与范数；`indexReplace`/`indexPrune` 时 `forgetVectors(workspace)`；向量扫描上限与块上限一致。
- 测试 `tests/index-vectors.test.ts` 1 项（排序、替换后立即生效、裁剪、不同模型不比较）。
- 文档：README「Optional integrations」、`templates/config.example.json`（加 `index.embedding` 本地 Ollama 示例与 `market.indexes`）、tutorial 07 的上限数字。

M4 多会话回收（只在普通模式启用）
- `packages/cli/src/session-workspace.ts`：`reclaimDelayMs()`（默认 5 分钟，`OGMA_SESSION_RECLAIM_MS` 覆盖，0 关闭）；定时器（间隔 min(60s, 时长)，unref）调用 `reclaim()`：跳过当前会话、无 `reload` 的 handle、未隐藏满时长的、`canReclaim()`（缺省用 `canClose()`）为假的；对其余调用 `view.releaseTranscript()`。`hiddenSince` 在切走、后台打开、后台有变化（refresh(changed)）时记时间。`activate()` 在 `select` 之后，若已释放则 `await handle.reload()`。
- `OgmaView.releaseTranscript()`：可见、busy、待审批、加载中时拒绝；清空 content/tools/toolTargets/草稿流状态，置 `released`；`showMessages()` 清除该标记。编辑器草稿不受影响。`transcriptReleased` getter。
- `native-tui.ts` handle：`canReclaim: !agent.busy && !view.attentionCount`，`reload`：`history("latest")` 后 `showMessages`。
- M4b 附着模式回收（2026-11-17 已接上）：`attached-tui.ts` 的 handle 增加 `canReclaim`（空闲即可，不用 `canClose` 的 `backgroundSettled`）和 `reload`。`reload` 在快照没有 session 时先 `synchronize`，会话 id 不符时 `session.resume` 回该 handle 的 `fixedId`，再 `messages.read` 该 id。`refresh()` 在已显示过对话时不再因为快照没有 session 而画成空白。`/resume` 经 `AttachedNavigation` 打开另一个受监控会话。
- 测试：`session-workspace.test.ts` 新增 1 项（时长、busy 不回收、切回 reload、后台变化重新计时）；`tui-interactions.test.ts` 新增 1 项（隐藏才释放、草稿保留、showMessages 恢复）。

PTY 实测 `tests/session-lazy-reclaim-pty.test.ts`（2 项，2026-11-17 单独运行通过，约 5 秒；未重跑全量）
- 用源码入口（`--import tsx` + 探针模块记录 `releaseTranscript` 成功次数到文件），预置 60 条消息的 Long 会话和 1 条的 Other 会话。两种模式都验证：首屏只有最新一页，PageUp 到顶后出现 LAZY-30，`/resume Other` 后等一次新的释放（附着模式启动时还会先监控一个临时会话，不能把更早的释放算进去），再 `/resume Long` 后重新显示 LAZY-60。

其他
- CHANGELOG Unreleased 新增 4 条；TODO「暂缓增强」改写为 M1–M4 完成记录、M4b 未完成、验证结果、pnpm 原因；R1 说明需先提交再出候选。

### 已知风险与未验证

- https 远程索引只用假 fetch 测过；MCP 市场安装后的真实连接未试。
- `/market` 在附着模式只经由代码路径接线，没有 PTY 或人工验证。
- 懒加载在单页消息很少（内容不足一屏）时不会自动触发，需要 Ctrl+P。
- 启动 p95 210 ms，超过 200 ms 参考线（与之前相同，参考值不是门槛）。

接手后的下一步（用户已要求「提交推送并出候选」）：

1. （已完成）全量：`npx tsc --noEmit && node scripts/build.mjs && npx vitest run && node --test scripts/*.test.mjs`（`pnpm check` 在网络差时卡住，可设 `npm_config_manage_package_manager_versions=false`）。
2. （已完成，`ce4869b`）提交推送（含 `pnpm-workspace.yaml` 若有改动），提交信息结尾加 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`。
3. （已完成，2026-11-17）干净打包 `d0269ab`：`artifacts/release/ogma-0.4.0-darwin-arm64.tgz`，SHA-256 `8b0d66f7b420da767c237f8dc4a3bf162ad337a10e9492473b34cddbb2b7011a`，`dirty: false`。`pnpm release:pack` 含类型检查、构建、164 个文件 1055 项测试、26 项脚本检查和 `check:release`；`pnpm check:install`、`pnpm check:upgrade HEAD` 通过。记录见 [candidate-20261117](../docs/validation/candidate-20261117.md)。同日 `ce4869b` 的脏包已替换。该包不含 M4b。
4. 用户用候选包做 R1 真实账号验收。M4b 只在源码上用 PTY 测过，没有重跑全量，也没有重新打包。

已放弃并从活动文档删除：云配置同步、公开商店、`--plain`、footprint/PSS 全矩阵、全异常矩阵、完整辅助技术专项。`docs/validation` 中的历史提及未改，`docs/history` 已于 2026-11-23 删除；`docs/specs/shared-memory-soak.md` 的 footprint/PSS 是现有 soak 基准的测量方法，保留。

未验证 / 未确认：

- Kimi Code 真实账号登录，模型在线刷新，原生 PTC、回退、预算的真实调用：未验证（归入 R1）。
- `tests/attached-workflows-pty.test.ts` 曾在全量运行中失败一次；之后单独连跑 3 次、全量 1 次都通过，未能复现，原因未确认。
- 旧候选 `b675fc1` 与同日 `dirty: true` 的 `ce4869b` 包都已替换。当前候选是 `d0269ab`。R1 真实账号仍未做。
- 插件市场已用真实 GitHub 仓库试装成功；真实的 https 远程索引未验证（只用假 fetch）。M2 与普通模式 M4 已在 PTY 中实测；人工终端未试。
- `pnpm check` 卡住：到 npm 注册表的网络不稳定导致 pnpm 校验自身签名时等待；`npm_config_manage_package_manager_versions=false` 可跳过。

约束（继续有效）：不得实测 Claude、Gemini 账号（易封号），测试用假 fetch 且拒绝意外 URL；只在用户要求时提交；`pnpm-workspace.yaml` 改动必须提交；新增第三方库须先经用户同意；性能不得慢于 pi-tui 的 p50/p95。代理环境若带 `NO_COLOR=1`，Markdown 对照会失败（主题去掉颜色）；打包和检查要去掉 `NO_COLOR` 与 `FORCE_COLOR`。

## 2026-11-08 · 候选之后的工作区改动

本批开发已收口，改动保留在工作区，尚未进入 `3674c4b9` 安装包。未发布或替换现有安装；真实订阅及人工终端验收仍待完成。本批不再追加功能。

- [x] 测试精简：删除两项源码字符串检查及一项重复的空保存测试；去除固定空格/RGB 和补全文案出现次数断言，移除自动保存单元测试的重复数据库准备。保留候选去重、实际终端恢复、权限和并发保护，并修正手动保存掩盖定时器问题、只看首屏误判补全结果的用例。补全精简后相关 2 项测试通过。
- [x] 测试准备：忽略生成的原生辅助程序，跟踪构建脚本和依赖锁文件；已用隔离目录验证重建条件。
- [x] 跨项目恢复/导出错误明确显示会话所属目录和 `--cwd` 提示。
- [x] 文件补全：支持引号、反斜杠及以 `@` 开头的文件名，生成可被附件正确解析的引用。含转义引号的目录内继续补全需按 Tab；独立包仍需系统提供 rg。
- [x] 附件栏：按选中位置删除重复引用；草稿变化后旧点击区域失效，避免覆盖新输入；窄窗口跟随键盘选中项显示。
- [x] 图片识别：遵循附件解析的代码/引号边界，保留代码块和行内代码中的示例路径。
- [x] 详情与搜索：旧详情动作执行前重新核对有效性；鼠标搜索与 `/` 一致返回列表；无匹配、加载中和加载失败各自显示。支持 ID 与标题等关键词组合搜索，不区分大小写。
- [x] 首尾导航：Home/End 在列表选择首尾项，在详情滚动到正文首尾。
- [x] 页面文本：标题、说明、列表项、按钮及错误提示清理终端控制字符并保持单行；详情正文保留换行。列表搜索使用同样清理后的文字，避免可见名称搜不到，相关 2 项用例及类型检查通过。
- [x] 忽略规则：补全禁用全局 rg 参数；文件列表、搜索、索引和补全在非 Git 目录也遵循 `.gitignore`。
- [x] 空项目文件列表返回正常空结果，不再误报工具失败；取消仍按取消处理，复用现有工具用例及类型检查验证。
- [x] 文件读取输出超限时明确提示并返回截断状态，后续行仍可按行号读取；新增一个必要用例验证长行截断和后续分页，类型检查通过。
- [x] 文本读取和写入入口拒绝无效 UTF-8，避免把乱码当作源文件或写回损坏数据；原始字节读取仍可用，写入失败保留原文件并释放锁。复用字节读写用例验证，最新相关 17 项测试及类型检查通过。
- [x] 索引：支持文件名中的换行及空项目刷新；排除无效 UTF-8 和空字节，搜索同样过滤旧缓存；刷新移除被排除文件的旧索引。文件列表不完整时在更新前报错。
- [x] 搜索：按列表结束标记判断完整性，不再误判含 `[Output truncated]` 的文件名；输出达到上限时提示缩小范围，工具说明标明每文件最多 30 条匹配及总输出限制。

本批删除 3 项测试，新增 3 项必要用例（终端控制字符防护、Home/End 导航、文件读取截断）；其余修复复用现有用例。最新合并检查：工作区状态、TUI 交互、图片标记和命令补全 4 个文件共 47 项通过。索引/忽略规则此前相关 19 项通过，后续工具修复运行对应用例；代码改动的类型检查均通过。没有重跑全量检查；下面的 783 项通过记录属于旧候选，不能作为当前工作区的全量验证结果。

## 2026-11-08 · 草稿、图片与跨项目查询

以下改动已冻结为本地候选 `3674c4b9`，主工作区仍未提交。独立试用包位于 `artifacts/candidates/3674c4b9/cli/`，未发布或替换现有安装。

- [x] 删除无调用的草稿恢复方法及对应测试，保留保存期间新编辑的等待验证。
- [x] 限制图片备份文件名长度，确保长文件名的临时截图仍能留存。
- [x] 图片路径不再被中间目录的扩展名截断，也不再将 `.png.backup` 当作图片。
- [x] 图片发送引用保留反斜杠、引号和开头空格，剪贴板入口同步处理。
- [x] 图片预览按会话目录解析相对路径，支持 `~/`；实际 PNG 读取及渲染已验证。
- [x] 预览错误及快捷键提示适应窄窗口；快速缩放回原尺寸时也丢弃过期绘制结果。
- [x] `sessions --all` 在同一数据目录跨项目查找会话，并在文字及 JSON 输出中提供所属目录；复用 CLI 查询/导出测试验证默认隔离和显式跨项目查询。

打包前完整检查通过：783 项测试、26 项脚本检查。首次包的空缓存安装及终端恢复通过，独立包也已用内置运行环境验证跨项目查询和逐会话导出。重新打包的另一个 npm 包因网络错误/超时未完成安装验证，单独放在 `unverified-npm/`，不能沿用首次包报告。详见[候选记录](../docs/release-readiness.md)。本候选未重跑升级回退、真实订阅或人工终端验收。

## 2026-11-01 · 整理与打磨

已在 main 本地分批提交，未推送。之前的切片已于 2026-11-23 删除，Git 历史保留。

- [x] 测试基建：`pnpm test` 先自动构建，PTY 测试单独串行。
- [x] steer 改为不中断正在运行的工具，同批剩余调用跳过并配对结果。
- [x] 未提交改动收口，修复队列/`/follow` 无效、草稿未清、Pi 视图高度等问题。
- [x] 命令统一注册表；补全、`/help` 和分发一致。
- [x] 共享 helper、死导出、移动端遗留和旧品牌资产清理。
- [x] 性能对照冻结基线，无退化；渲染微优化无可测收益，未做。
- [x] 测试去重、时序等待、颜色断言和命名整理；全量负载下的进程观测时序测试已稳定。
- [x] 滚动位置提示；Backspace 删除图片 chip，Ctrl+- 撤销。
- [x] 文档：删除被取代的原始数据，归档历史文档，同步 README、architecture、CHANGELOG。
- [ ] F6、R1 与人工终端验收（见 [TODO](../TODO.md)）。
