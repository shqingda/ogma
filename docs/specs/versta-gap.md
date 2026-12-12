# Versta 换用 Ogma 内核：功能差距

日期：2026-12-12。对照对象：Versta `fb26c45` 的 Go 内核（`kernel/`、`llm/`、`proto/proto.go`；`tasks/` 只有计划与交接文字），以及 Ogma 当前的 ACP v2 与 `_ogma/*` 扩展（[acp-ogma-extensions.md](acp-ogma-extensions.md)）。Versta 仓库只读，未改动。

Versta 以后通过 ACP v2 驱动 Ogma，取代自带的 Go 内核。下表每项写三件事：Versta 现在怎么做；Ogma 用什么提供；或者这项留在 Versta 的 Go 后端。

最后一栏标出已补的缺口：“是”为第一轮，“第二轮”“第三轮”“第四轮”为之后各轮（见文末）。

## 总表

| 类别                     | Versta 现在                                                                                                                           | Ogma 提供 / 归属                                                                                                                                                                                                                                                                                             | 本轮                   |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------- |
| 多账号                   | `accounts.list` 列出 `provider` 或 `provider/label` 形式的账号，同一 provider 可有多个（`llm/auth/credential.go`），会话记住所用账号  | **第二轮已补**：凭据按 `provider--label` 另存，`_ogma/accounts/login`/`logout` 带 `account`，`_ogma/accounts/list` 返回 `accounts`；会话的模型选择记住账号，ACP 配置项 `account` 切换；模型名可写 `provider@account/model`（用于 `fallback`、子 agent 与轻量模型）                                           | 第二轮                 |
| 额度显示                 | `AccountQuota`（剩余百分比、重置时间、窗口），按订阅类 provider 的接口拉取（`llm/auth/quota.go`）                                     | **留在 Versta**：额度接口按 provider 各不相同，只用于显示，与 agent 运行无关。Versta 的 Go 后端可以继续用自己的 `QuotaStore` 拉取，不经过 Ogma                                                                                                                                                               | —                      |
| 额度用完换账号           | `Settings.Fallback` 打开时，429、402 或报错含 quota/credit 等字样，且模型还没输出时，换到下一个账号的默认模型，并记录 `fallback` 事件 | Ogma 有 `config.json` 的 `fallback`（最多 4 个 `provider/model`），在模型未输出前遇到不可用错误时依次尝试。**缺口已补**：402 与额度类错误也算不可用；换模型时记录 `model.fallback` 事件，ACP v2 发 `_ogma/session/fallback` 通知                                                                             | 是                     |
| 定时任务                 | `automation.*`：cron / `@every` 计划、启停、立即运行、上次结果，到点在新会话里跑提示（`kernel/session/automations.go`）               | **留在 Versta**：调度器和计划表属于桌面应用（应用不开就不跑），到点时用 ACP `session/new` + `session/prompt` 让 Ogma 执行，用 `state_update` 判断结束与失败。Ogma 的 `schedule_task` 需要常驻 host，不适合                                                                                                   | —                      |
| 权限模式                 | 会话级 `ask`/`auto`/`full`                                                                                                            | ACP 配置项 `mode`。**第四轮已补**：按会话生效，运行中可以改，沙箱跟着会话的模式走；不再写 `permissions.json`                                                                                                                                                                                                 | 第四轮                 |
| “总是允许”规则           | `Rule{tool, prefix, unrestricted}` 持久保存在设置里；`Forever` 回答新增规则（`kernel/session/rules.go`）                              | **留在 Versta**：Ogma 2026-11-21 决定不做持久前缀或通配授权（用户 2026-11-22 确认）。v2 权限请求带 `subject`（`command` 型给出命令与 cwd），Versta 收到请求后按自己的规则匹配，命中就直接回 `allow_once`，不弹窗。会话内“本会话允许”用 Ogma 的 `allow_always` 选项                                           | —                      |
| 技能                     | 读取项目与用户的技能目录，可新建、开关、删除（`skill.*`）                                                                             | Ogma 读取自己的技能目录（`~/.ogma/skills`、项目 `.ogma/skills`、`config.json` 安装的技能）。**缺口已补（只读）**：`_ogma/resources/list` 列出技能、指令文件、子 agent 角色、提示模板、hooks 与配置的 MCP 服务器。编辑仍是文件操作，Versta 写文件后调用 `_ogma/resources/reload`                              | 是                     |
| MCP                      | 读 `.mcp.json` 与用户配置，需信任才连接，显示状态与日志（`mcp.*`）                                                                    | **留在 Versta**：Versta 管理服务器列表与信任，在 `session/new` / `session/resume` 的 `mcpServers` 里传给 Ogma（已实现，stdio 与 HTTP，只对该会话可见）                                                                                                                                                       | —                      |
| hooks                    | `PreToolUse`、`PostToolUse`、`Stop`，可编辑                                                                                           | Ogma 有 `config.json` 的 `hooks`（`tool.before` 可阻止、`tool.after`、`run.end`）。hooks 要在 agent 内部拦截工具，只能由 Ogma 执行。列表由 `_ogma/resources/list` 提供；编辑写 `~/.ogma/config.json` 后 `_ogma/resources/reload`。两边事件名不同，由 Versta 换算                                             | 是（列表）             |
| fork                     | `session.fork` 复制会话                                                                                                               | 已有：`_ogma/session/fork`（可给 `beforeSeq`）                                                                                                                                                                                                                                                               | —                      |
| rewind                   | `rewind`：在某条提示处回退对话、代码或两者，或从该处总结，或总结该处之前（`kernel/session/rewind.go`）                                | 对话：`_ogma/session/fork` 带 `beforeSeq`。**缺口已补**：`_ogma/session/rewind` 回退该提示及之后各轮记录的文件修改（`code`），或同时分叉对话（`both`）。**第三轮已补**：`summarize` 从该处总结。区别：Versta 就地截断原会话，Ogma 返回新会话、原会话保留。`summarize_before`（总结该处之前、保留之后）未提供 | 是；`summarize` 第三轮 |
| compact                  | `Prompt.Compact`，可用 light 模型                                                                                                     | `_ogma/session/compact`（返回续接会话）与自动压缩。**第三轮已补**：配置了 `lightModel` 就用它总结，没有或失败时用会话模型                                                                                                                                                                                    | 第三轮                 |
| 标题生成                 | 第一条消息后由 light 模型（没有就用会话模型）生成标题；`session.retitle` 按整段对话重新生成（`kernel/session/route.go`）              | Ogma 存储层原本只拿首条消息前 80 个字符当临时标题。**缺口已补**：ACP v2 会话第一轮正常结束后，若标题仍是这个临时标题，就用轻量模型生成；`_ogma/session/retitle` 按对话重新生成。都发 `session_info_update`                                                                                                   | 是                     |
| 子 agent 模型            | `Settings.Sub`：子 agent 统一用的账号与模型；`Settings.Light`：标题、压缩、建议用的轻量模型                                           | **第二轮已补**：`config.json` 的 `subagentModel`（角色和调用都没指定模型时用）与 `lightModel`（标题、建议用；第三轮起压缩也用）；`_ogma/settings/get`/`set` 读写，并即时作用于本连接的所有工作区                                                                                                             | 第二轮                 |
| 检查器的 git 状态与 diff | `workspace.info/diff/commit/push/pr/checkout`：分支、改动文件与行数、相对基准分支的提交、PR                                           | **留在 Versta**：这是对仓库的直接 git 操作，与 agent 无关，Versta 的 Go 后端已经实现。Ogma 侧只提供 agent 自己改的文件：`_ogma/changes/*` 与工具调用里的 `git_patch` diff                                                                                                                                    | —                      |
| 桌面通知信号             | 由会话状态推出：`wait`（等审批）、`run`、`fail`、完成未读；定时任务结束                                                               | 已有：ACP v2 `state_update` 的 `requires_action`（等审批或等表单）、`running`、`idle` 及 `stopReason`（`end_turn` / `cancelled` / `error` / `max_turn_requests`）；子 agent 状态镜像在 `subagent_update`。定时任务结束由 Versta 自己的调度器判断                                                             | —                      |
| 下一步建议               | 每轮结束后用 light 模型猜下一条提示（`turn.suggestion`）                                                                              | **第二轮已补**：`_ogma/session/suggest` 按需生成（轻量模型），没有明显的就回 `null`。由客户端决定何时调用，关掉建议就是不调用                                                                                                                                                                                | 第二轮                 |
| 旁问                     | `side.ask`：不进会话历史的旁路提问                                                                                                    | **第二轮已补**：`_ogma/session/side_question` 带着对话用会话模型回答，不用工具、不写进会话。**第三轮已补**：请求带 `questionId` 时用 `_ogma/session/side_question_chunk` 通知流式输出，可取消                                                                                                                | 第二轮；流式第三轮     |
| 会话标记                 | 置顶、归档、标记（`session.flag`）                                                                                                    | **留在 Versta**：纯界面状态，按会话 ID 存在 Versta 自己的设置里                                                                                                                                                                                                                                              | —                      |
| worktree                 | 会话可在独立 worktree 运行                                                                                                            | **第二轮已补**：`_ogma/worktree/list`、`_ogma/worktree/create`（与 TUI 的 `/worktree` 同一实现），客户端用返回的路径作为 `cwd` 新建会话。删除 worktree、合并分支仍留在 Versta 的 Go 后端（属于 git 操作）                                                                                                    | 第二轮                 |

## 第一轮实现

按优先级：

1. **标题生成**：`Runtime.generateTitle(session)` 按对话生成不超过八个词的标题（第二轮起用轻量模型）；ACP v2 在会话第一轮正常结束、标题仍是首条消息生成的临时标题时自动调用；`_ogma/session/retitle` 手动重生成。
2. **额度用完时切换**：402 及错误信息含 quota、usage limit、insufficient、credit 的失败也算“另一个模型可能回答”，触发 `fallback`；切换时记录 `model.fallback` 事件，ACP v2 发 `_ogma/session/fallback` 通知（`{sessionId, model}`）。
3. **rewind 代码**：`_ogma/session/rewind`。
4. **资源列表**：`_ogma/resources/list` 与 `_ogma/resources/reload`。

接口细节写在 [acp-ogma-extensions.md](acp-ogma-extensions.md)。

## 第二轮实现

1. **同一 provider 多账号**：`accountCredentials` 把一个账号的读写映射到 `provider--label`，登录、令牌刷新互不影响；`ModelSelection.account`；`Runtime.setModel` 的 `account` 参数（`null` 回到默认账号）。
2. **默认子 agent 模型与轻量模型**：`subagentModel`、`lightModel` 与 `_ogma/settings/*`。
3. **下一步建议**：`Runtime.suggestNext` 与 `_ogma/session/suggest`。
4. **旁问**：`Runtime.sideQuestion` 与 `_ogma/session/side_question`。
5. **worktree**：`listWorktrees`、`createWorktree` 与 `_ogma/worktree/*`。

## 第三轮实现

1. **用轻量模型压缩**：自动压缩、`_ogma/session/compact` 与 TUI 的 `/compact` 都用 `lightModel`；没有配置时和以前一样用会话模型。轻量模型失败时由会话模型重新总结。
2. **从某条提示撤回并总结**：`_ogma/session/rewind` 的 `action: "summarize"`。
3. **旁问流式输出**：`questionId` 与 `_ogma/session/side_question_chunk`。

行为变化：会话忙时 `_ogma/session/compact` 由 `-32603` 改为 `-32600`；被 `$/cancel_request` 取消的 `_ogma/*` 请求由 `-32603` 改为 `-32800`；标题、建议、旁问的花费计入 `budget` 上限。

## 第四轮实现

对应 Versta `docs/kernel-swap.md` 2.3 节的 A 组，接口见 [acp-ogma-extensions.md](acp-ogma-extensions.md) 的“运行中的会话”。

| #   | 内容           | 实现                                                                                                                                  |
| --- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| A1  | 插话           | `_ogma/session/steer`，每条插话之后有一次 `_ogma/session/steered` 通知：`inserted`（带 `messageId`）或 `discarded`                    |
| A2  | 撤回排队的消息 | 修了 bug：`$/cancel_request` 现在把还在排队的提示移出队列，不再执行                                                                   |
| A3  | 会话级权限模式 | `Runtime.setSessionPermissionMode`；只在内存里，Versta 要自己保存并在 `session/resume` 后重新设置                                     |
| A4  | 审批带回的信息 | 回答的 `_meta["dev.ogma/extensions"]` 里放 `reason` 或 `command`，**不是直接放在 `_meta` 下**；改过的命令重新走 hooks、权限模式和沙箱 |
| A5  | 崩溃后会话被锁 | 租约记录进程号、启动时间和主机；原进程确认不在就立即接管。不用再等约 30 秒                                                            |

同一轮还补了 A6 **网页搜索**：`web_search {query, allowedDomains?, blockedDomains?}`，与 Versta 一样抓取 DuckDuckGo 的结果页。参数名与 Versta 的 `allowed_domains`、`blocked_domains` 不同，由 Versta 换算；工具调用的 `kind` 是 `fetch`。每次搜索都走权限请求，`description` 写明搜索词和目标网站。

Versta 那边要注意：

- 以前改一个会话的 `mode` 会向同目录的其他会话发 `config_option_update`，现在不发，因为它们没有变。
- 没设过模式的会话显示 `ask`，但比明确设为 `ask` 更严（改文件也要问）。新建会话后应明确设置一次。
- A5 仍有要等的情况：无法确认原进程是否还在时，最长等 30 秒。重试的界面可以保留。

## 仍未做

- 额度查询（留在 Versta）；额度用完时按账号自动切换只在 `fallback` 里列出了那些账号时发生，Ogma 不会自动把所有账号当作备选。
- `summarize_before`：总结某条提示之前的对话、保留之后的。
- `docs/kernel-swap.md` 的 B 组（模型列表、只加内容不开始一轮、一次性文本生成、MCP 状态、token 明细与重试事件、Plan 模式选项）。
- 撤回已收下但还没进入对话的插话：Ogma 核心支持，ACP 没有暴露。
