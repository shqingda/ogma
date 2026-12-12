# Ogma 当前待办 · 2026-11-01

本文件是唯一完整活动清单。[执行计划](tasks/plan.md)记录顺序与约束，[当前切片](tasks/todo.md)记录正在实施的工作。2026-10-24 以前的历史清单已于 2026-11-23 删除，Git 历史保留。

## 固定边界

教程跟随当前产品范围。保留能力、独立/附着运行方式和默认自动变化观察；历史资料先预览再显式清理，默认不自动过期。聚焦 TUI。预算仍按 Agent 生命周期重置，持久预算和精确 token 计量暂缓。个人自用交付，不自动公开发布，不用整体百分比表示进度。

## 正确性与精简

- [x] C1 任务图倒序依赖失败误报环；已修复（2b534fa），见[缺陷记录](docs/validation/task-graph-false-cycle.md)。
- [x] C2 手动 compact/fork 初始化失败注入，避免可见的半成品会话和未继承 Plan；单事务发布（d27b7e0），自动压缩事务未改。
- [x] C3 普通/附着计划、搜索、会话和设置面板共用工作流，保留本地保护、epoch、权限、回执。计划与模型设置（d7af2ed）；会话 `/sessions`、`/resume` 切换前保存草稿、删除当前后补建，搜索分段请求与不前进页拒绝改为共用（本提交）。后续改到相关代码时顺手合并确证重复的函数/fixture/文档（原 C5），不单列、不以拆文件或删安全覆盖减行数。
- [x] C4 删除无生产调用的旧 acquire/release/claim API，保留旧数据库/回执兼容（77fc907）。

## 性能与空间

- [x] P1 当前构建普通/附着启动基线与最终对照。2026-10-26 起启动 p95 200 ms 改为参考值，不作硬性门槛，验收看同条件与冻结基线对照不退化；10-26 交替对照 p50 188.5/190.6 ms，无退化，见[精简记录](docs/validation/slimming-20261025.md)。输入 16 ms 仍保留。
- [x] P2 默认变化观察安全批读和 100/1k/10k 文件实测；保持 16 MiB 单文件、前后共享 64 MiB 内容预算（eae085f、8601dd7），见[精简记录](docs/validation/slimming-20261025.md)与[历史读取](docs/validation/change-history-performance-20261025.md)。
- [x] P3 减少流式状态/回执复制、无变化 Markdown/状态栏重建，生成中输入/滚动/取消正确。附着流式文本复制已去除（7686bf1），生成中输入/滚动/取消已测；未变用户消息复用着色行（每帧每条约 0.4 ms→0），状态栏文本未变不再清缓存（本提交）。
- [x] P4 本地增量到 PTY 输出 p95 ≤33 ms，覆盖 burst、长 Markdown、10k 历史和最终正文一致。合并窗口 24→12 ms（3d7636f）；流式 Markdown 只重解析稳定前缀后的尾部（2215cc8）；提交时一次性预热 emoji/CJK 宽度（本提交）。流式全矩阵已通过（独立/附着长 Markdown 30.10/29.04 ms，首标记均未变差）；启动 p95 不再作为勾选条件（见 P1），10-26 冻结基线与当前构建交替对照排除代码退化，见[流式记录](docs/validation/streaming-20261025.md)。
- [x] P5 macOS arm64 包裁掉 node-pty 外平台预构建，map 独立附件；核对清洁安装大小和 helper。裁剪与 map 分离（37eb6a4、1785a53）；10-26 `b0abdd9` 候选压缩 7.7 MiB、安装 186 MiB，清洁安装与 helper 验收通过，见[精简记录](docs/validation/slimming-20261025.md)。
- [x] P6 空间统计、清理预览及显式确认；重检运行和引用，保留文字、凭据、草稿、回执，资料失效可见（4b7221c、edc8020）。
- [x] P8 当前最终构建完整 30 分钟稳定性及一次内存快照。`156fef7` 94 轮通过，footprint 65.5→91.0 MiB 且增长放缓，见[收尾记录](docs/validation/final-20261026.md)。

旧构建附着三轮通过，普通仍有长尾，见[启动记录](docs/validation/startup-optimization-20261024.md)。旧 30 分钟及内存证据见[性能记录](docs/validation/performance-current-20261024.md)，不能冒充本轮测量。

## 整治后补齐

- [x] F1 自定义 provider 能力声明，UI/请求同源，未知能力明确（45fc6fc、5b940b0）。
- [x] F2 MCP 状态、断开、重连、工具注销，活动调用保护与退出回收（9ad173b）。
- [x] F3 本地资源显式安装与重载，保留信任边界，不新增市场/自动监听（797aaba）。
- [x] ~~F4 Hikaro/Pi 默认入口安装升级与双向集成~~：已交付后于 2026-11-11 移除，仅保留 pi-ai、pi-tui 库依赖（见 CHANGELOG Unreleased）。
- [x] F5 通用文件安全保存、可移植附件导出和缺失说明；不将任意二进制当模型文本（3ac5cf9）。
- [x] F6 真实长任务摘要质量：2026-11-16 用 xAI `grok-4.7`（默认推理强度）运行 `pnpm check:live-summary` 通过，5 次摘要调用，续接会话准确回答四项事实，用时 3 分 28 秒。首次失败暴露 `read_file` 读到 `limit` 时不说明文件是否结束，已修复；检查总时限由 240 秒改为 600 秒。原记录：真实长任务摘要质量仍待验收。订阅登录后运行 `pnpm check:live-summary`，核对分段摘要和续接会话的实际回答。2026-11-07 已用临时本地插件验证一条失败恢复路径：`run.start` 异步监听器抛错后，CLI 报出插件名与事件，当前回复正常完成。

## 2026-11-01 整理

- [x] 命令统一注册表（`packages/tui/src/commands.ts`），补全、`/help`、分发同源；保留分模式帮助/补全和命令工作流测试，移除仅搜索源码 `case` 字符串的检查。
- [x] steer 采用主流语义：不打断正在运行的工具，同批剩余调用跳过并配对结果，下一轮生效。
- [x] 跨项目会话按项目开关 Runtime；退出时等待未完成的打开。
- [x] 测试：PTY 单独串行并自动构建；去掉重复用例和固定等待；全量负载下的进程观测时序测试已稳定。
- [x] 交互：后台会话待处理提示、菜单显示 Enter 动作、设置显示当前值、滚动位置提示、图片 chip 删除与撤销。
- [x] 清理：死导出、重复 helper、移动端遗留、旧品牌资产、被取代的验证原始数据（可从 git `b0cf1fa` 取回）。
- [x] 人工终端验收：中文输入法候选窗、鼠标选择复制、不同终端主题（`pnpm check:ime`，2026-11-15 用户验收通过）。

## 最终候选

- [ ] R1 真实账号闭环：用户用源码构建（`pnpm build`，然后 `pnpm start`）验收 Kimi Code 登录，模型刷新，原生 PTC、回退与预算的真实调用（均未验证）。不打候选包：只有发版到 GitHub Release 时才打包（2026-11-23 决定，见 [PLAN](PLAN.md)）。不得实测 Claude、Gemini；GitHub Copilot 已按用户决定移除。上一个候选 `d0269ab` 见[2026-11-17 记录](docs/validation/candidate-20261117.md)；改名前的记录在[发布准备](docs/release-readiness.md)。
- [x] B1 本地 `pnpm ci:check` 预检入口；Actions 仅在明确确定发版时使用。

所有 GitHub Actions（含自动测试）仅在明确确定发版时执行。

- [x] R2 tutorial 清单/内容/路径完全未变；最终精简清单、性能对照及未验项准确记录。tutorial 18 个文件 SHA 与基线一致，见[收尾记录](docs/validation/final-20261026.md)。

## 去除上游依赖与 codemode（2026-11-11 起）

决策见 [PLAN](PLAN.md)。每步独立提交，pi-ai/pi-tui 在替换期间保留为对比基准。

收尾与基线

- [x] A1 当前 HEAD 全量 `pnpm check`：754 项测试、26 项脚本检查全部通过，无需修复。
- [x] A2 冻结性能基线，见[基线记录](docs/validation/baseline-20261111.md)。
- [x] A3 新候选包 `b675fc1`（`ogma-0.4.0`）：`release:pack`、`check:release`、`check:install`、`check:upgrade` 全部通过，见[候选记录](docs/validation/candidate-20261112.md)。

改名为 Ogma、新品牌与蓝色主题（见 [PLAN](PLAN.md)，先于 B–E）

- [x] R1 代码改名：包名、命令 `ogma`/`og`、标识符、`OGMA_*` 环境变量、`~/.ogma`、钥匙串 `ogma.providers`、`.ogma-lock`、`.ogma/skills`；不兼容旧名。
- [x] R2 安装、更新、发布脚本和 CI 指向 `shqingda/ogma`（GitHub 仓库由用户改名）。
- [x] R3 文档、tutorial、CHANGELOG 改名；带日期的验证记录保留原名（`docs/history` 已于 2026-11-23 删除）。
- [x] R4 品牌重做：Bricolage 字标、`og` 蓝色方块标志、蓝色色板、品牌页、导出图、海报、设计理念；删除太阳标志与 Dusk 方案，欧甘版归档。
- [x] R5 TUI 强调色改蓝（深色 Night、浅色 Ogma Blue），选中项蓝底白字；同步界面规范。
- [x] R6 `pnpm check` 全量通过，`git grep -i hikaro` 只剩历史记录，隔离目录试装通过。

codemode

- [x] B1 从工具 schema 生成带类型的签名说明；报错带工具名、参数和行号。每次请求按当时可用的工具生成 TypeScript 签名（带默认值的参数标为可选，嵌套最多三层；实际工具集约 920 字符），返回类型 `{ text, data?, isError? }` 写明。脚本错误改为 `TypeError: … (line 2:5)`，行号与脚本一致（原先是 JSON 原文，语法错误列号含包装前缀）；失败的工具调用文本前缀 `tool(args) failed:`，脚本结束时未处理的失败追加在输出末尾。
- [x] B2 中间结果只留沙箱；`print` 超限转存 artifact 并返回引用。超过内联上限（默认 32000 字符）时完整输出写入会话输出目录 `codemode-*.txt`（0600），返回开头部分和路径（`data.artifact`）；超过硬上限（默认 4 MB）后续 print 丢弃并注明，不再中断脚本。字符串原样打印，其他值打印 JSON。
- [x] B3 超时、并发、输出、参数上限可配置，调整默认值。`config.json` 的 `codemode`：`timeoutMs`、`concurrency`、`outputChars`、`outputCapBytes`、`argumentBytes`、`resultBytes`，带范围校验、未知字段报错。默认超时 30 s → 120 s（shell 默认 60 s，原来跑一次测试就可能超时），超时提示如何调大；并发、参数超限提示改为可操作的措辞。
- [x] B4 测单次固定开销，有收益再做预热。本机单次 p50 18.8 ms / p95 19.2 ms：起 worker 约 6 ms、加载 QuickJS 约 6 ms、建上下文和执行约 7 ms。预热最多省约 12 ms，不到一次模型往返的 1%，且常驻 worker 要处理脚本间状态隔离，不做。

去除 pi-ai（Claude、Gemini 只做离线对比）

- [x] C0 自有 provider 类型（`packages/provider-pi/src/types.ts`：凭据、登录、思考档位、内存凭据库；模型类型暂为 pi-ai 别名，C6 替换），TUI/测试不再直接引入 pi-ai；守卫测试 `tests/pi-ai-guard.test.ts`（仍直连 pi-ai 内部的 4 个测试列入白名单，随 C6/C8 缩减）。
- [x] C1 自写 fetch/SSE 传输层（`packages/provider-pi/src/transport/`：SSE 解析、超时与取消、SDK 同款重试策略、流式工具参数拼接），`--base-url` 的 Chat Completions 路径已不再经过 pi-ai。对比测试 `tests/openai-chat-parity.test.ts`（25 个场景，请求与解析结果逐项与 pi-ai 一致）；`pnpm bench:provider:check` 每块解析耗时约为 pi-ai 的 1/3（本机 p50：文本 1000 块 1.35 µs 对 3.69 µs，工具参数 1000 块 1.54 µs 对 4.66 µs）。
- [x] C2 xAI：自写 Responses API 传输层（`transport/openai-responses.ts`，C3 复用）、凭据解析与 OAuth 刷新（`auth.ts`：显式 key → 已存凭据（过期前 5 分钟在凭据锁内刷新，并发只刷新一次）→ `XAI_API_KEY`）、设备码登录（`oauth/xai.ts`，请求与 pi-ai 逐字段一致，已登录账号无需重新登录）。xAI 的对话和登录不再经过 pi-ai，模型目录仍来自 pi-ai（C6）。对比测试 `tests/xai-parity.test.ts`（29 项：请求、解析、错误措辞、凭据优先级、token 刷新、设备码登录）；`pnpm bench:provider:check` 中 Responses 每块解析耗时约为 pi-ai 的 1/4（本机 p50：文本 1000 块 0.97 µs 对 3.45 µs，工具参数 1000 块 0.83 µs 对 3.75 µs）。2026-11-12 用户订阅登录后 `pnpm check:live` 通过（grok-4.7 读文件、改 bug、跑测试、看 diff，8 秒）。
- [x] C3 OpenAI：API key（`OPENAI_API_KEY`）与 Sign in with ChatGPT（`oauth/openai-chatgpt.ts`：PKCE、127.0.0.1:1455 本机回调或粘贴回调地址、每次登录动态注册客户端、刷新带回发放的 client id）。之前经 pi-ai 的 ChatGPT 登录在 Ogma 里其实不可用（缺设备 ID），现在用 `~/.ogma/device-id` 里的安装 UUID。Responses 传输层补上 gpt-6 系列的中途推理档位（`configuration_update`，ChatGPT 登录时按规则不发）；速度档位（priority/flex）也改走自研路径，xAI 同样受益。Responses 测试夹具抽到 `tests/helpers/responses-fixtures.ts`。对比测试 `tests/openai-parity.test.ts`（27 项：请求、解析、工具声明方式、中途档位、服务档位计价、长上下文计价、跨 provider 历史、错误提示、ChatGPT 登录字段裁剪、token 刷新、浏览器回调与粘贴、端口占用、安装 ID）。2026-11-12 用户以 ChatGPT Pro 订阅登录后 `pnpm check:live --provider openai --model gpt-6-luna` 通过（读文件、改 bug、跑测试、看 diff，21 秒）；`check:live` 由此支持 `--provider`/`--model`。
- [x] C3b `openai-codex`：不做，随 pi-ai 删除（2026-11-13 用户决定）。pi-ai 的登录用官方 Codex CLI 的客户端 ID（`app_EMoamEEZ73f0CkXaXp7hrann`，带 `codex_cli_simplified_flow`），等同冒充官方客户端；ChatGPT 账号走 `openai` 的 Sign in with ChatGPT。
- [x] C4 Anthropic：API key（`ANTHROPIC_API_KEY`，或 `ANTHROPIC_AUTH_TOKEN` 作为 bearer token）走自写 Messages API 传输层（`transport/anthropic-messages.ts`）：提示缓存标记、自适应/按预算思考、中途推理档位标记、服务端回退模型及其计价、原生工具占位、消息线程（同一会话只发新消息，线程过期或端点不支持时按 pi-ai 规则重发并记诊断）、1 小时缓存写入计价、拒答与流内错误。Claude 订阅登录（Pro/Max）不支持：Anthropic 条款只允许订阅用于其自家应用，第三方用要冒充 Claude Code，有封号风险；opencode 2026 年也因 Anthropic 的法律要求删掉了这项。登录菜单不再提供订阅登录，已存的订阅凭据、`sk-ant-oat` token 和 `ANTHROPIC_OAUTH_TOKEN` 在请求前报错并提示改用 API key（`/login` 或 `ANTHROPIC_API_KEY`），不发请求；工作负载身份联合（`ANTHROPIC_FEDERATION_*`）也不支持。Anthropic 因此完全不再经过 pi-ai。严格工具（constrained sampling）、tool choice、temperature 等 Ogma 不发的字段未移植。对比测试 `tests/anthropic-parity.test.ts`（28 项，全部离线：请求与 headers、各代模型的思考参数、中途档位、并行工具与坏参数、回退模型、缓存计价、混合历史回放、9 种结束/错误情形、线程创建/续接/两种回退、凭据优先级、经 `createPiProvider` 的请求、API key 登录）；拒绝订阅的行为在 `tests/anthropic-auth.test.ts`（10 项：五种订阅凭据都报错且不发请求、订阅 token 与 API key 并存时用 API key、联合不被采用、登录菜单只给 API key、订阅登录在开始前被拒）；`pnpm bench:provider:check` 中 Messages 每块解析耗时中位数为 pi-ai 的 1/1.5–1/6（本机 p50：文本 1000 块 1.27 µs 对 1.88 µs，整块突发 1.05 µs 对 6.27 µs，工具参数 1.0 µs 对 1.84 µs）。未做任何真实 Claude 调用；真实验证由用户自行决定是否进行。
- [x] C5 Gemini：API key（`GEMINI_API_KEY`）走自写传输层（`transport/google-generative-ai.ts`），不再经过 pi-ai 和 @google/genai。请求体与 SDK 发出的逐字段一致：思考档位（Gemini 3+/Gemma 4 用 `thinkingLevel`，2.5 系列用预算，不支持关闭的模型退到最低档）、思考签名只回传给同一模型且须为 base64、Gemini 3+ 的调用 id 与函数结果内嵌图片（旧模型另起图片轮次）、工具 schema 的 `const` 改写为单值 `enum`。流的切分规则照 SDK（空行分事件、只认 `data:`、结尾残留报错、整块错误 JSON 直接失败），但做成线性时间：SDK 每切一个事件都重扫剩余缓冲，pi-ai 整块突发 1000 事件每块约 26–31 µs，Ogma 约 1.3–1.5 µs；缺 id 或重复 id 的函数调用照 pi-ai 生成新 id，查重改用集合。与 pi-ai 一样不重试。Gemini 1.5.2 本无订阅登录，不涉及冒充问题。对比测试 `tests/google-parity.test.ts`（31 项，全部离线：请求与 headers、10 种模型/档位的思考参数、思考与文本签名、函数调用及 id 生成、Gemini 3 与 2.5 的混合历史回放、11 种结束/错误情形、空内容、连接被拒、凭据优先级、经 `createPiProvider` 的请求、API key 登录；Ogma 不发 SDK 的 `x-goog-api-client` 标识）；`pnpm bench:provider:check` 中 Gemini 每块解析耗时中位数为 pi-ai 的 1/5–1/20（本机 p50：文本 1000 块 1.6 µs 对 8.3 µs，工具调用 1000 个 1.8 µs 对 11.8 µs）。未做任何真实 Gemini 调用。
- [x] C6 自有模型目录：Ogma 自己服务的四家（OpenAI、xAI、Anthropic、Google，共 89 个模型）的模型表由 `scripts/export-model-catalog.mjs` 从 pi-ai 1.5.2 导出到 `packages/provider-pi/src/models.json`，`models.ts` 读取；模型类型 `ProviderModel` 改为 Ogma 自有定义，`settings.ts` 的推理档位改用自有实现（与 pi-ai 对全部模型逐一核对一致）。这四家的模型列表、能力查询和 `createPiProvider` 不再加载 pi-ai 的任何模块（`tests/performance-startup.test.ts` 拦截全部 pi-ai 入口核对，并以当时仍走 pi-ai 的 groq 做反向对照），创建 provider 约省 10 ms（开发模式本机中位数 51 ms 对 62 ms）；其他 provider 的目录仍来自 pi-ai，列表保持 pi-ai 的顺序。核对：pi-ai 1.5.2 的所有 provider 都不在运行时拉取模型列表，目录全是打包的静态数据，`refresh` 实际不联网。对比测试 `tests/model-catalog-parity.test.ts`（3 项：表与 pi-ai 完全一致、全部模型的推理档位一致、完整列表顺序一致）。
- [x] C6b 联网刷新各家 `/models`（2026-11-16）：只在用户选 **Refresh model catalog** 时请求，登录后不再联网。按模型的协议请求：OpenAI 兼容服务 `GET {baseUrl}/models`（Bearer）、Anthropic 协议 `GET /v1/models`（`x-api-key`）、Gemini `GET /models`（`x-goog-api-key`）。表里没有的模型存 `~/.ogma/discovered-models.json`，沿用同 provider 首个模型的地址、请求头与方言；列表给了上下文长度、输出上限、价格、图片（OpenRouter 有）就用，没给就保守取 32000 上下文、8192 输出、不发推理参数、价格 0。Copilot 的刷新改为换新 token 并更新账号可用模型。测试 `tests/subscription-logins.test.ts`（全离线）。
- [x] C7a OpenAI 兼容服务（只用 API key，21 家、243 个模型）：Ant Ling、Baseten、Cerebras、DeepSeek、Groq、Hugging Face、Kimi For Coding、Moonshot AI（国际/国内）、NVIDIA、通义 Token Plan（4 个区域/套餐）、Together、小米（含 3 个 Token Plan 区域）、Z.AI（含国内编程版）改走自写 Chat Completions 传输层，模型并入 `models.json`（共 332 个，加载多约 0.4 ms），会话不再加载 pi-ai。传输层补齐 pi-ai 的全部思考方言（deepseek、zai、qwen、qwen-chat-template、chat-template、baseten、together、ant-ling、openrouter、string-thinking，以及思考 token 预算字段）、Z.AI 的 `tool_stream`、工具的 `strict: false`、会话亲和 headers 的 `openai` 格式、OpenRouter/Vercel 路由字段和 OpenRouter 计费回填（C7b 用）。Kimi 官方文档写明账号登录只给官方客户端、第三方工具用 API key，所以 Kimi 只收 API key（与 Claude 同样处理）；之前存过 Kimi 账号登录的会被明确提示改用 key。对比测试 `tests/api-key-providers-parity.test.ts`（初版 11 项：全部 243 个模型在各自支持的每个推理档位下请求与解析逐项一致，含思考与工具调用的历史回放；另有 DeepSeek、Z.AI、通义、Baseten、Together、Ant Ling 的方言细节、显式 key、错误响应、Kimi 登录提示）。反向对照改用仍走 pi-ai 的 mistral。`pnpm bench:provider:check` 中 Chat Completions 每块解析仍约为 pi-ai 的 1/3（本机 p50：文本 1000 块 1.33 µs 对 3.91 µs，工具参数 1.46 µs 对 4.25 µs）。
- [x] C7a2 用户点名的四家补全（2026-11-12）：DeepSeek 在 C7a 已有。MiniMax（国际/国内，8 个模型）走自写 Anthropic Messages 传输层（只用 API key，`MINIMAX_API_KEY` / `MINIMAX_CN_API_KEY`）。pi-ai 没有的三个入口参考 Magpie 的预设和各家文档补上，模型照搬 pi-ai 同款、只换 base URL（`scripts/export-model-catalog.mjs` 的 `DERIVED`）：Kimi For Coding Global（`api.kimi.ai/coding/v1`；pi-ai 的 kimi-coding 是 Kimi 文档里的国内地址 `api.kimi.com`，两边账号不通）、Z.AI 按量付费（`zai-api`，`api.z.ai/api/paas/v4`，5 个 GLM 模型）、智谱按量付费（`zhipuai`，`open.bigmodel.cn/api/paas/v4`，5 个，`ZHIPU_API_KEY`）。pi-ai 的 zai / zai-coding-cn 是 GLM Coding Plan 地址，按量付费的 key 发过去会走套餐。模型表共 356 个；登录菜单和模型列表也列出这三个 pi-ai 没有的入口，自有 provider 的环境变量检测不再经过 pi-ai。对比测试改名为 `tests/api-key-providers-parity.test.ts`（15 项：全部 API key 服务的模型在每个推理档位下与 pi-ai 一致，新入口对照 pi-ai 的同款模型；新入口的地址与模型、登录菜单、MiniMax 与 Kimi 国际区的细节）。
- [x] C7b 混合协议网关（878 个模型）：OpenRouter（Chat Completions 383 + Anthropic Messages 20，另支持官方公开的 OAuth PKCE 登录：浏览器回调到 127.0.0.1 随机端口与路径，或粘贴回调地址/code，换得不过期的 key）、Fireworks（两种协议 27 个）、Vercel AI Gateway（Anthropic 协议 307 个）、OpenCode Zen / OpenCode Go（四种协议都有，各协议都带 `x-opencode-session` 会话头）。`BuiltinProvider` 从单个 `api` 改为 `apis` 列表，按模型的 `api` 分派到对应传输层。`models.json` 共 1210 个模型（977 KB，导入约 3 ms，仍远低于加载 pi-ai）。对比测试扩到 21 项：全部模型每个推理档位逐项一致（Anthropic、Gemini、Chat Completions、Responses 四种回复），另有 OpenCode 会话头、OpenRouter 两种协议与登录后的 key、OpenRouter 登录流程（假的换 key 接口，浏览器回调与粘贴两条路径、失败提示、登录方式列表）。
- [x] C7c 订阅登录（2026-11-16 用户决定做 Kimi，Meta Muse 不做；GitHub Copilot 于 2026-11-18 移除）：Kimi For Coding 加 **Sign in with Kimi Code**（auth.kimi.com 设备码，Bearer 访问 `api.kimi.com/coding`，刷新失败 3 次重试、401/403/invalid_grant 提示重新登录）。用对方官方客户端的 ID（Kimi 官方客户端），条款上等同冒充，风险由用户账号承担；pi-ai 1.5.2 同样如此。原记录：条款核对（2026-11-12）：GitHub 只与 OpenCode 正式合作开放 Copilot 订阅；Kimi 账号登录只给官方客户端；Meta Muse 的 OAuth 只有社区实现。
- [x] C8 运行时移除 pi-ai，`provider-pi` 改名 `provider`（`createPiProvider` → `createProvider`）。只保留 Ogma 自写的 provider；pi-ai 才有的 Bedrock、Vertex、Azure、Cloudflare、Mistral、GitHub Copilot、Meta、Radius、OpenAI Codex 一并删除（2026-11-13 用户决定）。目录与登录只看自有表，`/models` 刷新不再联网，退出登录即删除保存的凭据。pi-ai 降为 devDependency，只供 8 个对比/启动测试和导出、基准脚本使用；守卫测试改为任何 `packages/` 代码都不得引用 pi-ai。
- [x] C8b 彻底删除 pi-ai（2026-11-13）：对比测试改为录制回放——`tests/helpers/pi-recording.ts` 在 pi-ai 还在时录下它每个用例的结果、发给假服务器的请求和登录等副作用（`OGMA_PI_RECORD=1`），存为 `tests/fixtures/pi-ai/*.json.gz`（共约 180 KB），之后回放与自写实现逐项比对，测试本身不变（约 180 项）；模型表的推理档位改为对比录下的 pi-ai 结果（覆盖 pi-ai 认识的全部模型）；`models.json` 改为手工维护，删除 `scripts/export-model-catalog.mjs`；`pnpm bench:provider:check` 对照录下的 pi-ai 每块耗时（`scripts/bench-provider-pi-baseline.json`，Apple M3 Pro，自写实现 p50 快 1.7–23 倍）。pi-ai 及其带进来的 OpenAI、Anthropic、Google、AWS SDK 都不再安装；守卫测试改为除录制工具外任何代码都不得引用 pi-ai。录音无法再重录，改动录下的行为需单独说明理由。

界面改版（左侧边栏标记，蓝色强调）

- [x] E1 用户消息去掉整行底色，改为左栏 `›` 标记；回复正文缩进对齐。
- [x] E2 工具调用折成单行（状态符号、工具名、目标、耗时），展开仍用 `/tools`。
- [x] E3 输入区去掉上下边框，只保留上方一条地平线；状态栏精简为一行。
- [x] E4 菜单、授权面板、工作台视图统一到新样式；浅色、深色、`NO_COLOR` 和 40×12 到 120×40 尺寸逐一核对。（2026-11-15 完成，待用户终端验收）

去除 pi-tui（每模块与 pi-tui 做输出与性能对比，不得更慢）

- [x] D1 宽度、截断、切片、分词、模糊匹配（2026-11-13）：`packages/tui/src/text/`（`width.ts` 按 pi-tui 1.5.2 的宽度规则移植，MIT 署名；`fuzzy.ts`；`east-asian-width.ts` 由 `scripts/generate-east-asian-width.mjs` 从 get-east-asian-width 1.6.0 生成 123 段宽字符表，不新增依赖），kernel 改为导出自有实现（pi-tui 组件内部仍用它自己的副本，D2 起逐步替换）。对比测试 `tests/tui-text-parity.test.ts`：全部码位宽度表、约 1500 条混合语料（中日韩、emoji 序列、组合与间距标记、泰/老挝文、全角、制表符、SGR、OSC 8、光标标记、控制字符）的宽度、截断（5 种省略号 × 16 种宽度 × 是否补齐）、切片（含 strict）、字符分类，以及仓库文件列表与模型名上的模糊排序，与 pi-tui 逐项一致。模块基准 `pnpm bench:tui:check`（不得慢于 pi-tui）：纯 ASCII 段整段处理、跳转到下一个转义序列，切片 ASCII 快 12.9×、带样式行截断/切片快 6.8×/7.5×，中日韩宽度/截断/切片快约 1.2×，模糊过滤快 1.1×，emoji 与纯 ASCII 宽度持平。端到端：`bench:check`、`bench:stream:check` 通过；与改动前交替对照启动 p50 约多 1 ms（两份宽度代码同时加载，D2 后消失），在噪声范围内。
- [x] D2 Text、VStack、HStack、ScrollView、SelectList、Input（2026-11-13）：`packages/tui/src/components/` 按 pi-tui 1.5.2 移植（MIT 署名），带样式的折行、背景填充与行合成在 `src/text/ansi.ts`；kernel 改为导出自有组件，栈与滚动视图沿用 pi-tui 的全局 layout-node 符号，备用屏布局照常识别（D7 前）。对比测试 `tests/tui-components-parity.test.ts`：语料与多行文本在 8 种宽度下的折行、背景、3000 组行合成与分段、Text 渲染、150 组随机 flex 栈、ScrollView 300 步状态序列、SelectList 与 Input 的按键/鼠标/粘贴序列，与 pi-tui 逐项一致（变异检查：去掉删除线行尾复位即失败）。`pnpm bench:tui:check`：折行快 1.1–1.2×（ASCII 段整段分词），栈渲染 1.2×，输入 1.15×，Text、SelectList、合成持平；检查对失败项会重测两次，排除单次 GC/JIT 抖动。守卫测试改为只认 import 语句。端到端：`bench:check` 通过（启动 p95 约 215 ms，仍是 200 的提示线以上，与 D1 相同）；`bench:stream:check` 的 standalone burst1000 在本机贴着 33 ms 线，与改动前交替各 3 轮对照（HEAD 30.9/31.4/32.0，D2 28.5/34.5/32.7 ms）区间重叠，属噪声。
- [x] D3 补全与键位表（2026-11-13）：`packages/tui/src/input/keybindings.ts`（键位表、`KeybindingsManager`、`getSelectPageIndex`）与 `input/autocomplete.ts`（斜杠命令、参数、路径补全）按 pi-tui 1.5.2 移植（MIT 署名）。pi-tui 用 fd 做的 `@` 模糊搜索没有移植：Ogma 从未配置 fd，那条路径总是返回空，`@` 引用一直由 `FileAutocompleteProvider` 用 ripgrep 搜索。kernel 把同一个键位管理器交给 pi-tui（`setKeybindings`），备用屏和转录搜索看到的绑定（含 Ctrl+Z 撤销）与以前一致。对比测试 `tests/tui-input-parity.test.ts`：键位表全等；5 组用户绑定下的解析、冲突、47 种按键序列逐个绑定的匹配、翻页索引；临时目录（子目录、符号链接与断链、空格、中文、方括号、隐藏文件）上约 60 种输入 × 3 种光标后文 × 是否 Tab 的建议、是否触发与补全结果，与 pi-tui 一致（变异检查：目录排序、冲突判定各改一处即失败）。`pnpm bench:tui:check`：按键匹配、命令/路径建议、补全应用均与 pi-tui 持平。
- [x] D4 Markdown 渲染（2026-11-13）：经用户同意，Markdown 解析用 `marked` 18.0.11 + `marked-cjk-friendly` 0.1.2（均 MIT、零传递依赖，本来就随 pi-tui 装在依赖树里，改为直接依赖，没有新增包；理由记入 `docs/architecture.md` 的第三方库表）。终端渲染器 `packages/tui/src/text/markdown.ts` 与 LaTeX 转字符 `text/latex.ts` 按 pi-tui 1.5.2 移植（MIT 署名），原来的 `markdown.cjs` 删除：`messages.ts` 直接引入自有模块，marked 在第一次渲染时经 `createRequire` 同步加载（不进启动路径，也不再打进启动包，运行时从依赖目录解析）。对比测试 `tests/tui-markdown-parity.test.ts`：16 篇文档（标题、中日韩强调、嵌套与任务列表、松散列表、代码块与未闭合围栏、嵌套引用、可折行表格、各类链接与引用定义、行内与块级数学、HTML 注释、转义、Setext、未闭合标记、长词与 emoji）× 3 套主题（含代码高亮与缩进）× 3 种边距 × 3 种默认样式 × 3 组选项 × 6 种宽度 × 有无 OSC 8 超链接，加上 5 篇文档逐字符的流式前缀（含宽度变化与 invalidate）和 56 条 LaTeX 的行内/块级渲染，与 pi-tui 逐行一致（变异检查：改分隔线长度、改上下标括号即失败）。`pnpm bench:tui:check`：长文档渲染、流式追加、改宽重排与 pi-tui 持平（起初慢约 13%，原因是每个 token 都新建闭包；改为每个组件缓存样式上下文后持平）。
- [x] D5 终端图片与终端能力检测（2026-11-13）：`packages/tui/src/terminal/image.ts` 按 pi-tui 1.5.2 移植（MIT 署名）：Kitty/iTerm2 协议、OSC 8 超链接与真彩色的环境检测（含 `PI_IMAGE_PROTOCOL`、`PI_TRUE_COLOR`、`PI_HYPERLINKS` 覆盖，D7b 已改为 `OGMA_` 前缀），图片编码、按格计算尺寸、Kitty 图片登记、放置、裁剪与删除，PNG/JPEG/GIF/WebP 头部读尺寸，无法显示时的文字替代。半块渲染本来就是 Ogma 自己的（`image-preview.ts`）。pi-tui 的渲染循环（TUI 量格子像素、备用屏临时关掉 iTerm2 图片、布局裁剪 Kitty 图片）在 D7 前仍用它自己的状态，kernel 用 `linkImageKernel` 把两边接成同一份：能力和格尺寸从渲染循环读，登记的图片同时告诉它。对比测试 `tests/tui-image-parity.test.ts`：33 种终端环境 × 12 组覆盖 × tmux 是否转发、缓存与覆盖序列、8 种长度的 Kitty 分块与 iTerm2 编码、7 种图片 × 3 种格尺寸 × 6 种宽 × 6 种高 × 是否优化比例、18 份图片数据（含截断、换行、错误签名）的尺寸、三种协议下的渲染与 9 种图片行的放置/裁剪、文字替代，与 pi-tui 一致（变异检查：裁剪起点改取整方式即失败）。`pnpm bench:tui:check`：编码与每帧的放置/裁剪持平（编码起初用 `+=` 拼接，写出时展平反而慢 1.6×，改为数组拼接后持平），读尺寸快 50–60×（只解码头部，不再解码整张图）。
- [x] D6 按键解析（2026-11-13）：`packages/tui/src/input/keys.ts` 按 pi-tui 1.5.2 移植（MIT 署名）：`matchesKey`、`parseKey`、`decodeKittyPrintable`、`decodePrintableKey`、`isKeyRelease`/`isKeyRepeat`、`Key` 与 `KeyId` 类型，覆盖传统序列、xterm modifyOtherKeys 与 Kitty 键盘协议（含锁定键、小键盘、非拉丁布局的基准键、Shift 符号的逻辑匹配、Windows Terminal 的 0x08）。Kitty 协议是否开启由 pi-tui 的终端协商，D7 前 kernel 用 `linkKeyKernel` 读它的状态。自研改进：按键标识只解析一次并缓存；同一输入连续匹配多个绑定时只解析一次 CSI 序列；不是 CSI 的输入不跑正则；`parseKey` 不再把 "constructor" 这类输入当作键名返回对象原型上的函数（pi-tui 的缺陷）。对比测试 `tests/tui-keys-parity.test.ts`：约 6000 种输入（全部单字节与 ESC 前缀、传统序列、47 个码位 × 15 种修饰 × 5 种事件的 CSI-u 及其 shifted/base 变体、方向/功能/F 键、modifyOtherKeys、粘贴）× 550 个按键标识 × Kitty 协议开关 × 是否 Windows Terminal 的匹配，以及键名、可打印解码、按下/松开/重复判断，与 pi-tui 一致（变异检查：Alt+B 不看协议状态、锁定键掩码、Ctrl+Alt 字母范围各改一处即失败）。`pnpm bench:tui:check`：键位匹配快约 4.7×，键名与解码快约 2×。人工终端验收与 D7 一起做。
- [x] D7 终端、渲染循环、alt screen；人工终端验收（输入法、宽字符、鼠标、resize、退出恢复、Terminal.app Shift+Enter）2026-11-15 用户验收通过。
  - [x] D7a 终端层（2026-11-13）：`packages/tui/src/terminal/` 的 `process-terminal.ts`（raw 模式、括号粘贴、Kitty 键盘协议协商与 modifyOtherKeys 回退、进度与 OSC 7501 程序状态、退出恢复）、`stdin-buffer.ts`（把输入切成按键、终端回复与粘贴）、`program-status.ts`，按 pi-tui 1.5.2 移植（MIT 署名），去掉 Ogma 不支持的 Windows 分支；环境变量改为 `OGMA_ESC_TIMEOUT`、`OGMA_TUI_WRITE_LOG`、`OGMA_PROGRAM_STATUS`。Kitty 协议状态由自有终端直接设置，D6 的衔接删除。经用户选择，macOS Terminal.app 的 Shift+Enter 改用自写原生模块 `packages/tui/native/shift-state.c`（约 30 行 C，Node-API 进程内调用 CoreGraphics 查询 Shift；不需要 Node 头文件，构建时编译并复制到 `dist/`，只在 Terminal.app 第一次按 Enter 时加载，冷加载约 285 ms、热加载约 2 ms，pi-tui 自带的约 84 ms；外部进程方案每次约 30 ms，超过输入时限，未采用）。对比测试 `tests/tui-terminal-parity.test.ts`：37 段输入（按键、CSI-u、SGR/X10 鼠标、颜色/DA1/Kitty/XTVERSION/图形回复、CAN 中止、未完成的控制串、ESC ESC 前缀、粘贴）按所有两段、三段和逐字符切分喂入，约 4800 种，按键/粘贴事件与缓冲余量一致；终端在 6 组操作序列 × 3 组环境下写出的序列、转发的输入、Kitty 状态、退出恢复一致；协商回复、ESC 超时、Shift+Enter 归一化、程序状态编码一致（变异检查：退出恢复、协商超时、ESC ESC 后的 APC 各改一处即失败）。`check:release` 检查安装包里的原生模块能加载。`pnpm bench:tui:check`：输入切分快约 1.3×。
  - [x] D7b 渲染循环与备用屏（2026-11-14）：`packages/tui/src/render/` 按 pi-tui 1.5.2 移植（MIT 署名）：组件接口与 Container、光标标记和鼠标分发（`component.ts`，叶子模块，组件直接引用，不再经过 kernel 产生导入环）；渲染循环（`tui-base.ts`：焦点、浮层及其焦点恢复、输入路由、16 ms 节流与按键即时渲染、终端颜色查询、格尺寸回复、退出恢复）；布局（`layout.ts`：栈分配、滚动视图、滚动条、被滚出的 Kitty 图片裁剪、命中测试）；备用屏（`alt-screen.ts`：差量写行、Kitty 图片缓存与淘汰、滚动与语义提示跳转、滚轮、拖选与双击/三击、链接点击、滚动条拖动、复制、闪现消息、回到底部提示、退出时把文档打印到主屏）；转录搜索、颜色回复解析、滚轮加速。去掉只在 Windows 生效的右键粘贴。D5 的 `linkImageKernel` 删除，图片状态只有一份；图片相关环境变量改为 `OGMA_IMAGE_PROTOCOL`、`OGMA_TRUE_COLOR`、`OGMA_HYPERLINKS`。kernel.ts 不再引用 pi-tui，守卫测试改为 packages 下任何文件都不得引用 pi-tui（pi-tui 只剩对比测试和基准在用，D8 移除）。对比测试 `tests/tui-kernel-parity.test.ts`：3 种组件树（隐式文档、带两个滚动视图和鼠标组件的布局、带 40 行 Kitty 图片的文档）× 3 组选项 × 2 种图片能力，各跑 9 段脚本（翻页、语义提示、缩放、焦点进出；滚轮与 Alt 滚轮、X10；拖选、双击/三击、自动滚动、右键；链接点击；组件点击与捕获；滚动条点击与拖动；搜索的输入、上下跳转、按钮悬停与关闭；四个浮层的锚点、百分比、边距、隐藏、聚焦与焦点恢复；颜色查询与晚到回复、配色变更、格尺寸；硬件光标与强制重绘）和退出，两边在假时钟上并行，每步写出的字节、屏幕行、滚动位置、选区、焦点、组件收到的鼠标事件、打开的链接一致；颜色回复解析、搜索匹配与索引、搜索框渲染一致（变异检查 28 处抓到 26 处，余下一处等价、一处无此代码）。`pnpm bench:tui:check` 新增 120×40、1 万行历史的帧基准：整屏重绘与只变一行持平（1.04×），滚动快 1.7×，拖选快 1.9×，搜索快 1.1×。端到端：`pnpm check` 1006 项通过，`bench:check` 通过（启动 p95 207 ms，仍在 200 的提示线附近），`bench:stream:check` 全部通过。人工终端验收（输入法、宽字符、鼠标、resize、退出恢复）待用户做。
- [x] D8 彻底删除 pi-tui（2026-11-14）：对比测试改为录制回放——`tests/helpers/pi-tui-recording.ts` 用代理替身代替 pi-tui 模块，录制时（`OGMA_PI_TUI_RECORD=1`）把 pi-tui 交回测试的每个值（返回值、属性、构造出的对象、异步结果、抛出的错误）按顺序记下，回放时按同样顺序交还；测试自己从 pi-tui 一侧算出的值（回调填的日志、渲染循环快照、终端写出与退出恢复）用 `recorded()` 整体录下。8 个对比测试的断言基本不变（64 项），录音存为 `tests/fixtures/pi-tui/*.v8.br`（共约 960 KB）；随环境变化的输入改为录下当时的值（仓库文件列表、get-east-asian-width 的宽度表按段录下），补全测试去掉读真实 `/tmp` 与 `~` 的 4 种输入。抽查变异：Input 提交值、配色报告解析各改一处即失败。`pnpm bench:tui:check` 改为对照录下的 pi-tui 耗时（`scripts/bench-tui-pi-baseline.json`，Apple M3 Pro，5 个进程各测一次取中位数）；不再两边交替，改为每个样本前先 GC（`--expose-gc`），pi-tui 基线用同样方式重测，否则 GC 全落在 Ogma 一侧。slice/emoji 约 1.0×，93% 的时间花在 `Intl.Segmenter` 本身，偶尔贴线属噪声（试过按 ASCII 段整段处理，分段调用反而慢 50%，已撤回）。编辑器从 `vendor/pi-tui` 并入 `packages/tui/src/editor/`（改用叶子模块导入、按仓库格式重排，Prettier 不再跳过），移植代码的 MIT 声明移到 `packages/tui/src/LICENSE.pi-tui`，构建时复制到 `dist/` 随包发布；`scripts/generate-east-asian-width.mjs` 删除（宽度表由录下的上游表校验），构建配置不再解析 pi-tui 的依赖。pi-tui 不再安装；守卫测试改为除录制工具外任何代码都不得加载 pi-tui，且它不得是依赖。端到端：`pnpm check` 1006 项通过（未安装 pi-tui），`bench:check` 通过（启动 p95 209 ms，提示线以上，与 D7 相同），`bench:stream:check` 全部通过。录音无法再重录，改动录下的行为需单独说明理由。

## 体验与性能（2026-11-21 起）

计划经用户批准：退出两步确认、增加本会话内授权、未知 `/x` 保留草稿。已提交（`f86a688`、`8f2a9a6`、`216dde0`）。

- [x] U0 体感延迟基准：`scripts/bench-ux.mjs`（`pnpm bench:ux`、`bench:ux:check`），普通与附着两种模式测 Enter 反馈、回复完成、Ctrl+O、切换会话、`/model`、改窗口大小；基线冻结在 `7e23ee6`（`scripts/bench-ux-baseline.json`），门槛同 bench-tui（p50 ×1.1、p95 ×1.25，5 ms 下限）。`OGMA_BENCH_UX_MODE` 只测一种模式。
- [x] U1 防误操作：空闲 Ctrl+C 先清草稿（可撤销）、2 秒内再按退出；Ctrl+D 在光标后有字时向前删除，留下草稿或运行中任务时要再按一次；对话视图运行中 Esc 停止；未知 `/x` 保留草稿并提示最接近的命令，再按 Enter 按消息发送；退出提示写实际命令名。运行中退出先显示确认面板（2026-11-22）：写出会停止的任务数，Enter 停止并退出，Esc 留下；附着模式离开不停 host 任务，Ctrl+D 仍一次离开，Ctrl+C 的提示写出 host 上继续运行的任务数。
- [x] U2 审批：Allow for this session（`a`）、Allow once（`y`）、Deny（`n`，默认）；Esc/Ctrl+C 也受 500 ms 保护；面板截获 PgUp/PgDn。Runtime 内存中按会话保存精确匹配的授权，敏感路径、Git 控制文件、工作区外写入、不受沙箱限制的命令不提供；`/permissions` 列出与撤销；RPC `approval.respond` 增加 `remember: "session"`，`permissions.grants`、`permissions.revoke`。决定记入 PLAN.md。
- [x] U3 macOS 键位：Shift+PgUp/PgDn、Shift+↑/↓、Alt+↑/↓、Ctrl+F、Ctrl+T、Ctrl+R、Ctrl+L、Shift+Tab 作为额外默认键（用户改过的键不覆盖；pi-tui 键位表对比测试不变）；本机 macOS 选中复制走 pbcopy，失败显示 Copy failed。
- [x] U4 反馈：Enter 先渲染「Sending…」再做一次性文字排版预热（普通模式首个提示 Enter 反馈 p50 63 → 1.6 ms），命令提交仍先预热；启动后空闲 1 秒预热；运行中显示已用秒数；失败的运行写出下一步；状态栏窄时保留模型名；`/model provider/model` 只改本会话。错误行随历史读回（2026-11-22）：`messagePage` 把落在两条消息之间的失败 `run.end` 附到前一条消息（`runError`），视图在该消息后画出错误行；模型上下文走 `contextHistory`，不含这些行。
- [x] U5 运行中不阻塞：`/settings` 可打开；顶部可加载更早历史，运行中不丢较新的条目；最近 3 条用户提示不被裁掉，其余最旧的先裁，转录有上限；「Finish or cancel…」类阻塞显示为普通提示并退回命令。运行中 `/changes` 只读查看（2026-11-22）：列表和差异照常，回滚与重做按钮隐藏，并写明原因；运行结束后同一界面恢复回滚。普通与附着模式都支持；Runtime 自身仍拒绝运行中回滚。
- [x] U6 可发现性：Ctrl+P 列出全部斜杠命令（需要参数的放进输入框）；补全隐藏 `hiddenFromCompletion` 中的 5 个命令（`login`、`logout`、`exit`、`steer`、`questions`），只输入 `/` 时不列 16 个低频命令，输入前缀后仍可补全（见 `packages/tui/src/commands.ts` 的 `typedOnly`）；已移除 `/follow`（改为在 `/settings` 切换运行中 Enter 行为，状态栏显示 `Enter: steer` / `Enter: queue`）；`/plan`、`/tasks`、`/context-window`、`/thinking`、`/speed`、`/permissions`、`/market` 支持参数选项补全；`/help` 按键分 Conversation、Composer、Menus、Approvals 多行列出（附着模式含 Shift+Enter）；Ctrl+P → Preview an attached image 用键盘打开 `[Image #N]`（计划写的是附件栏 Enter；附件栏只列文件引用，所以改放在 Ctrl+P）。跳过：对话视图常驻一行标签栏——会改变每一帧的布局，影响无法重录的对照录音和大量 PTY 断言。
- [x] U7 性能：附着模式空闲时预加载模型中心模块，首次 `/model` 约 130 → 52 ms；`bench:ux:check` 全部通过。试过 Ctrl+O 先读第一页再开面板：慢的样本变快，但常见情况从 3 ms 变成 15 ms，已撤回。剩余主要等待是 16 ms 帧间隔（面板先画外框、数据后到时多一帧），未改渲染循环。
- [x] U8 低色彩：NO_COLOR 下选中项用反显（同宽，不含颜色）；不支持真彩色的终端改用最接近的 256 色（`OGMA_TRUE_COLOR` 可覆盖；真彩色输出不变）。图片半块预览仍用真彩色。
- [x] 人工验收（Terminal.app；本机未装 iTerm2）。2026-11-23 Agent 用 PTY 代测（`dist/ogma.mjs --demo`，临时 `--home`，脚本不入库）通过：空闲两次 Ctrl+C 退出（退出码 0）；`!sleep 20` 中按 Esc 约 60 ms 停止并显示 Stopped；在转录行上拖选后经 pbcopy 进入系统剪贴板，双击选中单词；`NO_COLOR=1` 菜单选中项用反显、无颜色；`TERM_PROGRAM=Apple_Terminal` 且无 `COLORTERM` 时只输出 256 色；Ctrl+L 全屏重绘（屏幕没坏时看不出变化）；xterm 序列 `ESC[1;2A` 滚一行，`ESC[5~` 翻一页。用户在 Terminal.app 实测 Shift+↑/↓ 没有反应，原因见 U9。
- [x] U9 Mac 键位缺陷（2026-11-23 验收发现，用户选择修好提示跳转）：
  - 已修复：跳到上一条或下一条提示（Alt+↑/↓、Ctrl+↑/↓）原先在任何终端都不生效。`scrollToPrompt` 只找 OSC 133;A 标记（`packages/tui/src/render/alt-screen.ts:405`），Ogma 没有组件输出这个标记。现在用户消息带 `›` 的首行以 `OSC133_PROMPT_START_MARK` 开头（`packages/tui/src/messages.ts`）；布局在绘制前去掉它，标记不写到终端。测试 `tests/model-settings.test.ts` 新增 1 项。PTY 复测（3 条长提示）：Alt+↑ 依次到 CCC、BBB，Ctrl+↑ 到 AAA，Alt+↓ 回到 CCC；整个会话的终端输出中没有 `ESC]133`。
  - Terminal.app 默认键位表（`/System/Applications/Utilities/Terminal.app/Contents/Resources/keyMappings.plist`）只有 ←/→ 加 Shift、Control、Option 的条目，没有 ↑/↓ 的；用户的 Basic 描述文件也没有自定义键位。所以 U3 写的「Mac 能到达」对 Shift+↑/↓ 与 Option+↑/↓ 不成立。Ogma 收到 xterm 序列时行为正确。README 写明在 Terminal.app 设置里添加 4 个 Send Text 键位；这组设置步骤没有在 Terminal.app 中实测。
  - Mac 键盘没有 PgUp/PgDn 与 Alt 键：分别对应 Fn+↑/↓ 与 Option。README 键位表已写明。

## 对比主流 agent 的缺口（2026-11-22 起）

来源：2026-11-22 对照 pi、omp、opencode、Claude Code、Codex CLI、Grok Build 的盘点。用户决定：第一批做 G1–G5；网页只做 `web_fetch`，不接 provider 原生搜索；持久前缀授权不做，保持 2026-11-21 决定；提醒扩展现有响铃开关，默认仍关。决定记入 [PLAN](PLAN.md)。

第一批

- [x] G1 系统提示词写出运行环境：本地日期、平台与架构、会话开始时的 Git 分支、沙箱限制（无网络或允许的域名、只写工作区与临时目录、`.git` 只读、工作区外只读系统工具路径与已配置路径）。Agent 创建或资源重载时生成，不逐轮变化。实现：`Runtime.environmentInstructions`（`packages/runtime/src/index.ts`），分支由 `packages/tools/src/repository.ts` 只读 HEAD 文件得到，不启动 git；文字不随权限模式变化。
- [x] G2 指令文件分层：`~/.ogma/AGENTS.md`（随 `--home`）、Git 根到 cwd 各级 `AGENTS.md`、cwd 的 `.ogma/AGENTS.md`；同一目录没有 `AGENTS.md` 时读 `CLAUDE.md`。越具体的文件越先分配 32000 字符预算；`/resources` 列出全部来源。实现：`loadInstructions` 加 `home` 参数（`packages/tools/src/index.ts`）；每个文件必须留在所在目录内，指向外部的符号链接被拒绝；不越过 Git 根，仓库外只读 cwd。
- [x] G3 沙箱例外：`config.json` 的 `sandbox.allowRead`、`allowWrite`、`allowedDomains`。敏感目录（`~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.netrc`、`~/.npmrc`、`~/.config/gh`、`~/.docker`、`~/.kube`、`~/Library/Keychains`、Ogma 数据目录）始终拒绝读写；`.git` 仍禁写；`/status` 显示生效的例外。实现：`packages/tools/src/sandbox-policy.ts` 校验与展开，经 `OGMA_SANDBOX_POLICY` 传给 `sandbox-runner.mjs`（shell 与 PTY）；不存在的拒绝路径跳过；允许域名时另开 `/etc` 符号链接与 `/private/etc/ssl`，否则 `curl` 读不到证书。`git_status`、`git_diff` 不传例外（它们关闭了 Git 配置，不需要更多路径）。未做：附着模式 `/status` 不显示例外——它只显示连接快照，没有 Runtime 配置字段，加字段要改协议。
- [x] G4 提醒：设置里的响铃开关同时覆盖运行完成、需要审批（含后台会话）、模型提问、运行失败；用户取消不响；默认仍关。设置项改名 Attention bell，键名仍为 `completionBell`；后台审批移到前台时不再响。
- [x] G5 过期文档：README 中 `--models` 的 Pi AI 说法、审批面板只写两个选项、IME 验收状态；PRODUCT.md 中渲染用 pi-tui 的说法。

第一批验证（2026-11-22，已提交为 `85b33a3`；随后 `216dde0` 精简斜杠命令、新增参数选项补全并在状态栏显示 Enter 模式，`9a168b0` 清理过期 `undici` overrides）：类型检查、构建、165 个文件 1094 项测试、26 项脚本检查全部通过。首轮全量有 1 项失败（`tests/pty.test.ts` 审批面板：`--home` 是工作区的上级目录，数据目录的禁写把工作区也关了），已修正为跳过包含工作区的拒绝路径，并加测试；重跑全量通过。网络白名单本机手动检查：允许 `registry.npmjs.org` 时 `curl` 返回 200，`example.com` 被代理拒绝（403），`/etc/hosts` 仍不可读。`bench:check` 与 HEAD 交替两轮：启动 p50 203.3/210.3 ms（HEAD）对 204.2/209.6 ms（改动后），无退化；p95 两边都高于 200 ms 参考线。`bench:ux:check` 失败项是 `standalone.sessionPicker.P95Ms`（约 25 ms，上限 19 ms），HEAD 同样失败（见 V3）；`standalone.resize.P95Ms` 首轮 16.3 ms 超限，之后 4 轮都通过。未验证：真实模型读到环境块后的行为。

第二批（2026-11-23，用户要求一次做完 G6–G20；已提交为 `1c76447`）

- [x] G6 `web_fetch`：新文件 `packages/tools/src/web-fetch.ts`。只收 http(s)，拒绝 URL 内账号密码；每次抓取经 `ctx.approve`；5 MB、30 s；同源重定向最多 5 次，跨源只报告不跟随；拒绝二进制类型；HTML 转文本并保留链接；`offset` 分页（默认 32000 字符，上限 100000）；结果头部标明内容不可信。计划模式可用。不接搜索服务。测试 `tests/web-fetch.test.ts` 7 项，全部用假 fetch，意外 URL 直接失败。
- [x] G7 编辑工具：`edit_file` 支持 `replaceAll` 与 `edits`（最多 100 项，按顺序，全部成功才写入；重叠匹配按次数计）；`write_file` 覆盖已有文件时须本会话读过或写过当前版本（按 sha256 记录），或给出 `expected`。`tests/core.test.ts` 新增 2 项。
- [x] G8 `read_file`：模型支持图片时返回 PNG/JPEG/GIF/WebP（≤4 MiB），否则报错提示换模型；PDF 由 `/usr/bin/osascript` 调 PDFKit 逐页取文本（新文件 `pdf-text.ts`，30 s 超时）；文本超过 2 MB 拒绝。`imageMime` 移到 `packages/tools/src/image-mime.ts`。测试 `tests/read-file-media.test.ts` 3 项。扫描版 PDF 没有文本层，取不到文字。
- [x] G9 LSP 诊断：`LanguageServers.afterWrite`（`packages/tools/src/lsp.ts`）在 `write_file`/`edit_file` 后发 `didChange`，最多等 4 s，最多列 20 行错误与警告。启动服务器单独审批（`lsp_start`），会话内拒绝一次后不再问。测试 `tests/lsp-diagnostics.test.ts` 3 项（假语言服务器）。
- [x] G10 `/init`、`/review [BRANCH]`：新文件 `packages/tui/src/work-prompts.ts`，两种模式都发送固定提示词；`git_diff` 新增 `base` 参数（`--merge-base`，分支名校验）。测试 `tests/review-init.test.ts` 2 项。
- [x] G11 选分叉点：`/fork` 列出用户提示（新文件 `packages/tui/src/fork-picker.ts`），从所选提示之前分叉，并把该提示放进新会话草稿；`/fork all` 复制全部。存储 `deriveSession` 加 `beforeSeq`；协议新增只读方法 `session.forkPoints`，附着模式可用。测试 `tests/fork-point.test.ts` 2 项。
- [x] G12 提示模板：新文件 `packages/runtime/src/prompt-templates.ts`、`packages/cli/src/prompt-commands.ts`。项目模板覆盖同名用户模板；内置命令名保留；文件不得经符号链接指出目录；单文件 64 KiB、最多 200 个。两种模式都进补全。测试 `tests/prompt-templates.test.ts` 2 项。
- [x] G13 子 agent 角色：新文件 `packages/runtime/src/agent-roles.ts`；`subagent` 新增 `role`、`model`、`tools`。调用只能收窄角色的工具，不能放宽；未知工具拒绝；模型先解析成功才创建子会话。测试 `tests/subagent-roles.test.ts` 2 项（本地 fixture provider）。
- [x] G14 `-p --json`：首行 `session`，随后每个事件一行；运行失败退出码 1；下游提前关闭管道（EPIPE）时取消运行而不崩溃。测试在 `tests/session-settings.test.ts`。
- [x] G15 ACP：新文件 `packages/cli/src/acp.ts`，`ogma --acp`。按 agentclientprotocol.com 的规范实现：逐行 JSON-RPC，stdout 只写协议消息；`initialize`、`session/new`、`session/prompt`、`session/cancel`、`session/update`（文字、思考、工具调用及其结果）、`session/request_permission`（允许一次、本会话允许、拒绝）。不提供 `session/load`；客户端传来的 MCP 服务器不连接，只写 stderr 日志。测试 `tests/acp.test.ts` 3 项；另用真实 CLI 进程 `--acp --demo` 端到端跑通（stdout 12 行全部是 JSON，退出码 0）。未验证：在 Zed 中实际使用。
- [x] G16 键位与 mcp 命令：`~/.ogma/keybindings.json`（新文件 `packages/tui/src/keybindings-file.ts`，启动时读取，问题写在启动提示里）；`ogma mcp add|list|remove`（新文件 `packages/cli/src/mcp-command.ts`、`packages/runtime/src/config-file.ts`，原子写入，`list` 不显示环境变量的值）。测试 `tests/user-config-commands.test.ts` 2 项。
- [x] G17 `/market` 无索引时给出三步引导与示例条目（`setupGuide`）。`tests/market.test.ts` 新增 1 项。
- [x] G18 `rg` 检查：`install.sh` 装完后检查；启动和一次性模式写出安装命令（新文件 `packages/cli/src/requirements.ts`）。测试 `tests/requirements.test.ts`、`scripts/install.test.mjs`。
- [x] G19 长会话回看：在较早的一页向下滚过底部时读入更新的一页，保持位置；仍最多保留 40 条。`/older`、`/newer`、`/latest` 移出补全，键入全名仍可用。`tests/tui-interactions.test.ts` 新增 1 项，`tests/tui-command-completion.test.ts` 已更新。
- [x] G20 配置式 hooks：新文件 `packages/runtime/src/hooks.ts`；`tool.before` 退出码 2 阻止工具，`tool.after` 退出码 2 把 stderr 交给模型，`run.end` 后台运行；其他失败只作警告。只认用户自己的 `config.json`。测试 `tests/config-hooks.test.ts` 2 项。

第二批验证（2026-11-23，提交前的工作区）：`pnpm check` 通过，即类型检查、构建、176 个文件 1131 项测试、26 项脚本检查。之后对 14 个新文件或改动文件做了 Prettier 格式化，重跑类型检查和受影响的 12 个测试文件（118 项），全部通过。未运行：基准测试（`bench:*`）。未验证：真实模型下的 `web_fetch`、图片与 PDF 读取、LSP 诊断、子 agent 角色；在 Zed 中使用 ACP。

事件：2026-11-23 手动检查 `ogma mcp` 时，`--home` 被放在 `--` 之后，测试条目 `docs` 写进了用户真实的 `~/.ogma/config.json`。已删除该条目，当时文件为 `{}`（与没有该文件的行为相同）；之后的检查都在临时目录中进行。用户之后自行清空了 `~/.ogma`。

ACP v2（2026-12-11，Versta 通过 v2 接入内置 Ogma；未提交）

- [x] G21 ACP v2：`ogma --acp` 用官方 SDK `@agentclientprotocol/sdk` 2.14.0 的 `agentProtocolRouter` 分流，请求 1 走原 v1（`acp.ts` 未改），请求 2 及以上走 v2（schema `v2.0.0-beta.6`）。新文件 `packages/cli/src/acp-serve.ts`（路由器与 v1 桥接）、`acp-v2.ts`（请求处理）、`acp-v2-session.ts`（事件 → `session/update`）、`acp-v2-diff.ts`（变更日志 → `git_patch`）、`acp-v2-ogma.ts`（`_ogma/*` 扩展，规格 `docs/specs/acp-ogma-extensions.md`）。覆盖：prompt 插入即回 `messageId`、held prompt、`state_update`（running / requires_action / idle + stopReason + background）、按 ID 的消息与工具调用 upsert、结构化 diff、终端（输出块、退出、`terminal/cancel`）、带 title/subject 的权限请求、`session/resume` 回放与 `replay_complete`、`idempotencyKey`（重启后仍有效，靠持久化的 `commandId`）、子会话（`subagent_update`、`session_message`、取消）、list / delete / set_title / close、config options、`usage_update`、`plan_update`、`compaction_update`。v1 的两处边界变化（初始化前的请求、JSON 数组都回 `-32600`）经用户同意。测试：`tests/acp-router.test.ts` 3 项、`tests/acp-v2.test.ts` 11 项（SDK v2 客户端）、`tests/acp-v2-diff.test.ts` 2 项（`git apply --check` 校验）、`tests/acp-v2-cli.test.ts` 1 项（构建后的 CLI 进程，两次启动：完整会话，再 resume 回放）。TCK：v2 176 PASS / 0 FAIL，CONFORMANT；v1 改动后 59 / 2，记录见 `docs/validation/acp-tck.md`。进度（2026-12-12）：第二轮的四项（`ask_user` → `elicitation/create`、客户端 MCP 服务器、`additionalDirectories` 与 `systemPrompt`、计划模式下的子 agent 宣告）都已做完，见 G22；类型检查、`pnpm check` 与 TCK 都通过，停在未提交状态。仍未做：unstable 特性。验证（2026-12-11）：`pnpm check` 通过（类型检查、构建、180 个文件 1148 项测试、脚本检查），本次新增和改动的文件都通过 Prettier 检查；全仓 `prettier --check .` 有 59 个文件不合格，HEAD 上就是如此（与本次无关，未改）。未验证：与 Versta 的实际对接、真实模型。
- [x] G22 ACP v2 会话设置（2026-12-12，未提交）：`ask_user` 在客户端声明 `elicitation.form` 时映射为表单 `elicitation/create`（带 `toolCallId`，等待期间 `requires_action`，取消时发 `$/cancel_request`；拒绝或关闭表单当作取消问题；未声明时仍报 “Structured questions require an interactive client”）。`session/new` 与 `session/resume` 接受 `mcpServers`（stdio、HTTP；会话打开时连接，工具只对该会话和它的子 agent 可见，名称形如 `mcp1_SERVER_TOOL`，每次调用仍需批准；resume 替换旧的一组，关闭会话时停止服务器；新文件 `packages/cli/src/acp-v2-setup.ts` 先校验，非法参数回 `-32602` 且不建会话）、`additionalDirectories`（必须是已存在的目录；`read_file`/`write_file`/`edit_file` 视同工作区，shell 与终端沙箱可读写；`list_files`、`search` 仍只看 cwd）、`systemPrompt`（`append` 追加，`override` 替换开头的默认身份句，工作区与环境说明、AGENTS.md 保留；resume 省略时沿用本连接设过的）。这些都不持久化，客户端在 resume 时重发。运行时新增 `Runtime.setClientSetup`、`Runtime.observe`（给自家前端，包括计划模式会话的事件；第三方插件仍看不到）；工具策略新增 `refusal`，别的会话的客户端工具报 “Unknown tool”，`tool_search` 也不列出。说明：子 agent 不能在计划模式下启动（`subagent` 不在计划工具里），原限制只在子会话本身处于计划模式时出现；改用 `observe` 后不再依赖计划模式状态。测试：`tests/acp-v2-setup.test.ts` 10 项（含 stdio MCP 桩服务器、真实 macOS 沙箱写入）。TCK v2 186 PASS / 0 FAIL；v1 59 / 2，与上轮相同。验证：`pnpm check` 通过（181 个文件 1158 项测试、26 项脚本检查）；只对改动过的文件跑了 Prettier。未验证：真实编辑器的表单、HTTP MCP 服务器的实际连接、额外目录里 `.git` 的写保护（沙箱只保护 cwd 的 `.git`）。
- [x] G23 Versta 换用 Ogma 内核的差距（2026-12-12）：对照 Versta 的 Go 内核（只读）写了 `docs/specs/versta-gap.md`，逐项写明 Versta 怎么做、Ogma 用什么提供、或留在 Versta 的 Go 后端（额度查询、定时任务、“总是允许”规则、git 检查器、会话标记、MCP 服务器管理留在 Versta）。第一轮补了：自动与按需标题（`_ogma/session/retitle`）；402 与额度、余额用完也触发 `fallback`，回退时记 `model.fallback` 事件并发 `_ogma/session/fallback`；`_ogma/session/rewind`（回退某条提示及之后各轮的文件修改，或同时分叉）；`_ogma/resources/list`/`reload`。第二轮补了：同一 provider 多账号（凭据按 `provider--label` 另存，`ModelSelection.account`，ACP 配置项 `account`，模型名 `provider@account/model`）；`config.json` 的 `subagentModel` 与 `lightModel` 及 `_ogma/settings/get`/`set`；`_ogma/session/suggest`；`_ogma/session/side_question`；`_ogma/worktree/list`/`create`（与 `/worktree` 共用实现）。规格见 `docs/specs/acp-ogma-extensions.md`。测试：`tests/acp-v2-versta.test.ts` 10 项、`tests/provider-accounts.test.ts` 4 项；共享的 v2 测试客户端移到 `tests/acp-fixture.ts`（`connectV2`），fixture 加了 `light`、`spent` 两个模型和 `[delegate]`。验证：类型检查通过；`pnpm check` 通过（183 个文件 1172 项测试、26 项脚本检查）；TCK v2 186 PASS / 0 FAIL，v1 59 / 2（与上轮相同，`acp.ts` 未改）；只对改动过的文件跑了 Prettier。未验证：真实 provider 的多账号登录与令牌刷新（测试用内存凭据库代替钥匙串）、真实模型生成的标题和建议质量、与 Versta 的实际对接。当时未做的三项见 G24。
- [x] G24 G23 留下的三项（2026-12-12，未提交）：(1) `lightModel` 也用于自动压缩、`_ogma/session/compact` 和 `/compact` 的总结；没有配置时沿用会话模型；轻量模型失败时由会话模型重新总结，并记 `context.summary_model_failed` 事件；总结长度按会话模型的窗口限制。(2) `_ogma/session/rewind` 新增 `action: "summarize"`：返回新会话，指定提示之前的消息原样保留，从该提示起换成一段总结，文件与原会话不变。(3) `_ogma/session/side_question` 带 `questionId` 时用 `_ogma/session/side_question_chunk` 通知流式输出，可取消。顺带修了：客户端收到 `idle` 后立即压缩或回退会误报会话忙；`_ogma/*` 请求被取消时回 `-32800`（原为 `-32603`）；标题、建议、旁问的花费计入 `budget` 上限。测试：`tests/acp-v2-versta.test.ts` 新增 5 项，`tests/context-budget.test.ts` 新增 1 项。验证：`pnpm check` 通过（183 个文件 1178 项测试、26 项脚本检查）；TCK v2 186 PASS / 0 FAIL，v1 59 / 2（与上轮相同，`acp.ts` 未改）。未验证：真实模型的总结质量、真实 provider 的流式旁问、与 Versta 的实际对接。仍未做：总结某条提示之前的对话（Versta 的 `summarize_before`）。
- [x] G25 Versta 换内核前必须有的 5 项（2026-12-12，未提交；对应 Versta `docs/kernel-swap.md` 2.3 节 A 组）：(A1) `_ogma/session/steer` 插话，通知 `_ogma/session/steered` 说明已进入对话或没用上。(A2) 修 bug：对排队中的 `session/prompt` 发 `$/cancel_request` 后，提示仍会执行；先写了能复现的测试再修。(A3) ACP v2 的 `mode` 按会话生效，运行中可以改，子 agent 与沙箱跟随会话的模式，不再写 `permissions.json`；TUI 的目录默认值不变。(A4) 权限回答的 `_meta["dev.ogma/extensions"]` 接受 `reason` 与 `command`；改过的命令重新走工具策略、参数检查、hooks、权限模式和沙箱，不能用的命令按拒绝处理，不退回执行原命令。(A5) 租约记录进程号、启动时间和主机，原进程确认不在就立即接管，否则仍等 30 秒到期；这项在存储层，TUI、RPC 和 ACP v1 也受益。测试：新增 `tests/acp-v2-control.test.ts` 11 项、`tests/lease-takeover.test.ts` 4 项，`tests/acp-v2-cli.test.ts` 新增 1 项（真实 `kill -9`）。两项 PTY 测试（`local-question-recovery-pty`、`question-recovery-pty`）原来断言崩溃后要等租约到期，按 A5 改为由运行中的进程持有租约来验证“占用时不能保存”。验证：`pnpm check` 通过（185 个文件 1194 项测试、26 项脚本检查）；TCK v2 186 PASS / 0 FAIL，v1 59 / 2（与上轮相同，`acp.ts` 未改）。未验证：与 Versta 的实际对接、真实模型、Linux 上的进程判断。
- [x] G26 `web_search`（2026-12-12；用户同意，改变 2026-11-22 “只做 `web_fetch`”的决定）：参照 Versta 抓取 DuckDuckGo 的 HTML 结果页，不要 API key，最多 10 条（标题、URL、摘要），可按域名筛选。每次搜索都请求审批，提示写明搜索词和目标网站；Plan 模式可用；`auto` 模式不会自动批准。被限流、要求人机验证、状态码异常或页面认不出时返回明确的错误，只有网站自己说没有结果才算没有结果。测试：`tests/web-search.test.ts` 6 项，用本机的假页面。另手动查过一次真网站（`nodejs`），解析正确；真实的“无结果”页和限流页没有遇到，只用假页面测过。验证：加入 `web_search` 后 `pnpm check` 通过（186 个文件 1200 项测试、26 项脚本检查）；依次重跑两版 TCK，v2 为 186 PASS / 0 FAIL / 110 SKIPPED（CONFORMANT），v1 仅有的 2 个失败仍是 `ACP-ERROR-003`、`ACP-SESSION-004`（`acp.ts` 未改）。

遗留问题与未验证（原记录在 tasks/todo.md）

- [ ] V1 `/market`：https 远程索引只用假 fetch 测过；市场安装的 MCP 没有真实连接过；附着模式没有 PTY 或人工验证。
- [ ] V2 懒加载：一页不足一屏时不触发，只能用 Ctrl+P。
- [ ] V3 波动原因未确认：`bench:stream:check` 贴 33 ms 线；`bench:ux:check` 普通模式 Ctrl+O p95（2026-11-22 交替对照 HEAD 与改动后都约 24–27 ms，上限 19 ms）；`tests/attached-workflows-pty.test.ts` 偶发失败。
- [x] V4 G1–G4 人工验收：打开 Attention bell，触发一次需要审批的命令，会响铃；`/status` 显示 Sandbox 行；在 `~/.ogma/config.json` 配置 `sandbox` 后，沙箱命令能用到 `$HOME` 下的工具链。2026-11-23 Agent 用 PTY 代测（临时 `--home`）通过：Attention bell 打开时，审批面板出现与运行完成各写出一次 BEL，默认关闭时不写；`/status` 的 `Sandbox:` 行依次显示 `extra read: none`、`~/go/bin`、`~/go/bin, ~/Library/Application Support/go/telemetry`；不配例外时 `!ls ~/go/bin` 被拒，配 `~/go/bin` 后列出 `gopls`，再配 telemetry 目录后 `gopls version` 不再报 `upload.token: operation not permitted`。用户在 Terminal.app 上也复现了 telemetry 报错。发现：沙箱只限制读写，不限制执行（sandbox-runtime 0.0.83 的配置文件写死 `(allow process-exec)`），所以 `~/go/bin/gopls` 不配例外也能运行；README 已补充这一点。

不做

- 持久前缀或通配授权规则（2026-11-21 决定，2026-11-22 用户确认保持）。
- provider 原生网页搜索：需要各 provider 的接口或 API key。2026-11-22 用户选择只做 `web_fetch`；2026-12-12 用户改为同意加 `web_search`（DuckDuckGo 结果页，见 G26），provider 自带的搜索仍不做。
- Linux、Windows、会话分享与云端协作（产品定位：macOS、本地、无云端）。

## 已交付，移出活动待办

批量/按轮回退、redo、会话删除快照/计划清理、运行历史分页、子任务持久索引、问题/答案草稿/steering 恢复、全文搜索、工具全文分页、图片导出及 macOS 剪贴板图片、Shell/插件观察与子任务汇总、插件协作取消、步骤执行证据、macOS 原进程组强停与前台有界收尾。

证据：[10-24 集成](docs/validation/implementation-2026-10-24.md)、[前台边界](docs/validation/foreground-process-boundary.md)、[逐项审计](docs/validation/completion-audit-2026-10-23.md)。旧包不替代新包。

## 暂缓增强

2026-11-15 完成：原生 PTC（Anthropic programmatic tool calling，`codemode.engine` auto/native/local，对方不支持时回退 Ogma 自己的 codemode）、按 provider 回报校准的 token 估算（不引入 tokenizer 库）、持久花费账本与日/月上限（`budget`，/status 显示）、自动跨 provider 回退（`fallback`）、`/worktree`（创建/列出，不在进程内切换工作区）、减少动画模式。

2026-11-16 用户决定做的下一批，当天已完成（已于 `ce4869b`、`bb87a65` 提交）：

- [x] M1 插件市场（`/market`，只做 skills 与 MCP）：不需要服务端，索引是用户在 `market.indexes` 列出的 JSON 文件（https 或本地路径；拒绝 http）。skill 按索引固定的 tag/commit 从 git 克隆到 `~/.ogma/market/skills/NAME@VERSION`，校验 SKILL.md 和子路径不越出仓库，按 `/resources install` 同样方式登记；MCP 写入 `mcpServers`，下次启动主进程生效。安装必须带 `--trusted`；升级替换旧版本目录；`/market list`、`/market remove NAME` 撤销。安装记录在 `~/.ogma/market/installed.json`。共享主进程拒绝远程调用。测试 4 项（本地 git 仓库与本地索引，假 fetch，无网络）；2026-11-17 用真实 GitHub 仓库 `anthropics/skills` 固定 commit 试装 `skills/pdf`：网络中断导致前两次克隆失败，第三次成功，Ogma 能加载该 skill，卸载后配置复原。克隆失败自动重试两次。https 远程索引只用假 fetch 测过。
- [x] M2 会话懒加载：对话滚到顶部时自动读取更早一页并插在上方，视图位置保持不动；最多保留 40 条，超出时丢掉最新的部分并提示可返回最新。Ctrl+P 的 Read earlier 保留。运行中不自动加载。单元测试 1 项；PTY 实测普通与附着模式各 1 项（PageUp 到顶后出现更早的消息）。
- [x] M3 Codebase 索引扩展：原有索引（`index.enabled`，默认关闭）上限从 500 文件 / 2000 块提高到 2000 / 10000；存储进程缓存解析后的向量，写入或裁剪时失效，不再每次搜索都解析全部 JSON 向量。嵌入仍用任意 OpenAI 兼容 `/embeddings`（可用本地服务），未新增第三方库。测试 1 项。
- [x] M4 多会话回收（普通模式）：隐藏且空闲 5 分钟（`OGMA_SESSION_RECLAIM_MS` 可改，0 关闭）的会话释放已渲染的对话（组件与渲染缓存），选中后重新读取最新一页；不关闭、不删除会话，草稿、审批与设置保留；运行中或待审批的会话不释放。单元测试 2 项，PTY 实测 1 项。
- [x] M4b 附着模式回收（2026-11-17）：隐藏的附着会话同样释放已渲染对话，选中后按该会话 id 读回最新一页。原因是隐藏客户端的快照可能没有 session，`refresh()` 会把画面画空。`/resume` 打开另一个受监控会话。PTY `tests/session-lazy-reclaim-pty.test.ts` 普通与附着各 1 项通过。未重跑全量，也未打进 `d0269ab` 候选包。

验证（2026-11-16，未提交的工作区）：类型检查、构建、1053 项测试（163 个文件）、脚本检查全部通过；`bench:tui:check` 第一次 render/diff 判为失败，重跑通过（该项不经过改动代码，判为噪声）；`bench:check` 通过（启动 p95 210 ms，超出 200 ms 参考线，与 D7/D8 相同）；`bench:stream:check` 全部通过。`pnpm check` 卡住的原因已查明：到 registry.npmjs.org 的连接不稳定（3 次中 2 次 SSL 错误或超时），pnpm 校验自身版本签名时等待；设 `npm_config_manage_package_manager_versions=false` 可跳过。
