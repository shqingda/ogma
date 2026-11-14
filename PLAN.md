# Ogma 产品与学习实施计划

## 产品与场景

独立终端 AI 编程助手。打开真实项目，读取代码、修改文件、运行检查；遇到权限或错误时能够恢复。先完成日常编程闭环，再完善上下文、恢复与共享主机。

## 本轮开发决策（2026-10-18）

验证范围：上下文/core/provider 定向测试、session-search 与 draft-recovery 测试、一个真实 PTY 崩溃恢复场景；性能单独测启动、输入回显、10k 事件与流式 burst。测试与性能结果分别记录，不把本地模拟的通过当作生产模型验收。

## 当前方向（2026-10-30）

聚焦 CLI/TUI、本地共享主机和可靠的编程闭环。继续按同条件基线验证性能，200 ms 启动 p95 为参考值。

## 真源分工

- 实现状态、缺口、验证规则：TODO.md。
- 架构细节：docs/architecture.md。
- 用户学习进度与阶段路线：/Users/shqingda/Documents/Build To Learn/Hikaro/学习地图.md。
- 本文件记录已确认的产品与学习决策，不复制实现待办。

## 已确认决策（2026-10-16）

- 沿现有项目实施，先真实编程闭环，再上下文与恢复，最后 Pi 双向互通（已于 2026-11-11 移除，见下）。
- 学习目标为判断方案、定位故障和验收结果。
- AI 编写代码，用户决定任务及修改范围，亲手运行并观察。
- 教学使用当前 Ogma 的已有功能，以实际操作理解机制；不以提出新功能或修改产品为开场。

## 构建与运行

依赖 Node 26.12.1+、pnpm 12.14.0、rg 和 C11 编译器。安装 pnpm install，构建 pnpm build，启动 pnpm start --new。具体操作由当前学习步骤给出；完整使用说明见 README.md。

## 授权交互决策（2026-10-17）

用户选择先完成本次允许／拒绝面板，再继续 S1 教学。旧方案要求手输 allow，重复操作成本高；改为固定面板、方向键与回车、Esc 拒绝，显示实际操作及原因并保留草稿。本次不引入会话授权，也不扩大自动审批规则。实现和验证状态以 TODO.md 为准。

## 整理决策（2026-11-01）

- steer 按主流方式（Pi、Claude Code、Codex）：不自动中止正在执行的工具或输出，新指令在当前工具结束后的边界生效；显式中断仍用 Esc/Ctrl+C。
- 命令统一到一个注册表，补全、`/help` 和分发同源。
- docs/validation 删除被取代的原始数据，保留结论与 SHA；brand 只删已取代的资产；tutorial 不动。

## Pi 集成决策（2026-11-11）

- 移除 Pi 进程集成（`--backend pi`、`--install-pi`、`--pi-command`、Pi 扩展 `/hikaro` 与 `pi-bridge.json`），不再以 Pi 双向互通为目标。
- 保留 `pi-tui`（终端渲染）库依赖（`pi-ai` 已于 2026-11-13 被自研 provider 层替换并删除）；pi-tui 只经 `packages/tui/src/kernel.ts` 引入，编辑器 vendor 到 `packages/tui/src/vendor/pi-tui`。

## 去除上游依赖决策（2026-11-11）

- 暂缓：持久预算、精确 tokenizer、原生 PTC、自动跨 provider 回退。对照 Pi 1.5.2：没有预算/花费上限，token 计数用"上次返回的 usage + 之后消息按字符数/4 估算"，同样没有 tokenizer。
- codemode：继续优化自家实现（更会用、省上下文、放宽限制、启动性能），不接 provider 原生 PTC。
- pi-ai：自研薄 provider 层（fetch + SSE 直连），不用官方 SDK。尽量覆盖主流服务，优先 xAI 订阅、OpenAI 兼容 endpoint、OpenAI、Anthropic，Gemini 也做。
- pi-tui：逐模块自研替换。默认自写；特别难或工程量巨大时才引入第三方库，每次引入前先征求用户同意。性能底线与 pi-tui 持平，目标全面超过，逐模块基准对比。
- 账号安全：Claude、Gemini 不做任何自动化真实账号测试（易封号，两家规则不同），只用本地假服务器和请求对比；真实调用只由用户本人发起。
- 界面：去掉照搬 Pi 的样式（用户消息整行底色条、带边框的输入框、彩色工具行），改为"左侧边栏标记"：左侧窄栏的符号区分说话人，工具折成一行淡色记录，输入区上方只有一条细线，没有边框。
- 顺序：收尾与基线 → pi-ai 类型收口 → codemode / pi-ai / pi-tui 三条线分步推进。分步清单见 TODO.md。

## 改名与品牌决策（2026-11-11）

- 产品改名为 **Ogma**（凯尔特神话中的口才之神、欧甘文字的发明者）。起因：品牌色换成红色后，"实心圆 + 字母"的标志容易让人联想到国旗；旧名字 hikaro 又绑定了"光/太阳"题材。候选里排除了 rune（与 Svelte 5 Runes、rune-rs、RuneScape 撞名）。
- 命令 `ogma`，简写 `og`。数据目录 `~/.ogma`、钥匙串 `ogma.providers` 从头开始，不迁移旧数据。仓库地址改为 `shqingda/ogma`，GitHub 上的改名由用户操作。2026-11-13：源码仓库 `shqingda/ogma` 改为私有；发版改到另建的公开仓库 `shqingda/ogma-releases`（只放发布包和 install.sh），安装脚本、`ogma update` 和文档都指向它。
- 品牌：字标为 Bricolage Grotesque Bold 的小写 ogma（转成路径）；标志是命令 `og` 两个字母放在 Ogma Blue 方块上。不用圆、太阳、旗帜类构图，避开被挪用过的北欧/凯尔特符号。当天短暂采用的 Dusk 砖红方案作废；2026-11-12 起欧甘笔画标志因看不懂而停用，归档在 `brand/archive/2026-11-ogham-stemline`。
- 主题色改为蓝色：Ogma Blue `#2B5FA6`（品牌主色、浅色终端强调色）、Night `#7AA8EA`（深色终端强调色）、Ink `#12131A`、Paper `#F4F5F7`。
- `docs/history` 和带日期的验证记录保留旧名，作为历史。
