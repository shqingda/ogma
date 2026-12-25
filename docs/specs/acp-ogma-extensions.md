# ACP v2 的 Ogma 扩展方法

`ogma --acp` 在客户端请求协议版本 2（或更高）时走 v2（`packages/cli/src/acp-v2*.ts`，官方 SDK `@agentclientprotocol/sdk` 2.14.0，schema `schema-v2.0.0-beta.6`）。下列 `_ogma/*` 方法是 Ogma 自己的功能，给 Versta 等客户端用；标准 ACP 客户端可以忽略。

## 发现

`initialize` 结果的 `capabilities._meta["dev.ogma/extensions"]`：

```json
{ "version": 1, "methods": ["_ogma/accounts/list", "..."] }
```

`methods` 列出本版实现的全部方法。未列出的方法回 `-32601`。参数错误回 `-32602`；其他失败回 `-32603`，`message` 是 Ogma 的错误文字。带 `sessionId` 的方法只接受本连接上用 `session/new` 或 `session/resume` 打开的顶层会话：未知会话回 `-32002`（`data.sessionId`），子会话回 `-32602`。所有请求都可以用 `$/cancel_request` 取消。

## 运行中的会话

### 插话

| 方法                  | 参数                  | 结果             |
| --------------------- | --------------------- | ---------------- |
| `_ogma/session/steer` | `{ sessionId, text }` | `{ steeringId }` |

给正在运行的会话补一条指令，不打断正在执行的工具。模型正在写回复时，写到一半的回复到此为止；工具正在运行（或在等审批）时，等它结束，同一批里剩下的工具调用跳过。之后这条消息进入对话，模型看到它再继续。`text` 最多 100,000 个字符，一个会话最多同时有 16 条没进入对话的插话。

会话没有在运行时回 `-32600`，客户端应改发 `session/prompt`。插话只属于当前这一轮，不会留到下一轮。

响应表示 Ogma 已收下，不表示已进入对话。每条插话之后有且只有一次通知 `_ogma/session/steered`：

- `{ sessionId, steeringId, state: "inserted", messageId }`：已进入对话。对应的 `user_message` 在它之前发出，`messageId` 相同。
- `{ sessionId, steeringId, state: "discarded" }`：这一轮先结束了（出错、取消或到了轮次上限），消息没有用上，也不会再用。要不要作为新提示发送由客户端决定。

插话很快进入对话时，通知可能比响应先到。

### 撤回排队的提示

会话运行时再发 `session/prompt`，提示会排队，轮到它进入对话时才回响应。在那之前发 `$/cancel_request`，提示就从队列里移除、不会执行，请求回 `-32800`；正在运行的这一轮不受影响。如果取消到达时提示已经开始执行，请求照常回 `messageId`，要停止它用 `session/cancel`。两个请求带同一个 `idempotencyKey` 等同一条提示时，全部取消才会撤回。

### 权限模式

配置项 `mode`（`ask`、`auto`、`full`）只对设置它的会话生效，同一目录的其他会话不变。子 agent 跟随启动它的会话。命令是否进沙箱也由会话的模式决定：只有 `full` 让命令不进沙箱。

运行中可以改，从下一次工具调用起生效。已经在运行的命令和已经发出的权限请求不受影响，后者仍然等客户端回答。

模式只在内存里：不写 `permissions.json`（那是 TUI 的目录默认值，ACP v2 也不读它），`session/close` 或进程重启后回到默认值。客户端要自己记住，在 `session/resume` 后重新设置；分叉、压缩、回退得到的新会话也要重新设置。默认值显示为 `ask`，但比明确设为 `ask` 更严：默认时每次改文件、运行命令都要问；明确设为 `ask` 后，工作区内的修改和沙箱内的命令不问，越出工作区或不进沙箱才问。要从已设的模式回到默认，用 `_ogma/session/clear_mode { sessionId }`，返回 `{ configOptions }`。

配置项 `plan`（`on`、`off`）开关计划模式：打开后只能读文件和搜索，模型用 `submit_plan` 交出计划。运行中、有排队消息、有后台终端或子 agent 时不能改，回 `-32600`。

### 权限回答里的附加信息

`session/request_permission` 的请求带 `_meta["dev.ogma/extensions"] = { accepts }`，列出这次回答可以附带什么：`reason` 总是可以，`command` 只在 `shell` 和 `terminal_start` 的请求里可以。客户端放在回答的同一个 `_meta` 键里：

```json
{
  "outcome": { "outcome": "selected", "optionId": "allow_once" },
  "_meta": { "dev.ogma/extensions": { "command": "npm test" } }
}
```

- `reason`（字符串）：选拒绝选项时有效，写进工具结果给模型看，超过 4,000 个字符的部分截掉。
- `command`（字符串）：选允许选项时有效，用它代替原来的命令；原命令不会执行。与原命令相同等于没改。命令为空、不是字符串、超过 16,000 个字符，或者请求不接受 `command` 时，按拒绝处理，不会退回去执行原命令。

改过的命令当作一次新的调用重新检查：工具是否可用（含 Plan 模式）、参数、`tool.before` hooks、会话的权限模式和沙箱。hook 禁止的命令照样被禁止；沙箱内的请求改了命令仍在沙箱内。对同一个问题（工具、是否进沙箱都没变）不再问第二次；问题变了会重新请求权限。选“本会话允许”时记住的是改过的命令；改成每次都要问的命令（例如涉及敏感路径）则不记住。

命令改过之后，agent 发一次 `tool_call_update`，带新的 `title` 和 `rawInput`；工具结果的开头注明用户改了命令，模型因此知道实际执行的是什么。

### 崩溃后的接管

一个会话同一时间只由一个 Ogma 进程执行，别的进程发提示会失败，错误为 `Session is running elsewhere`。原进程崩溃或被 `kill -9` 后，新进程可以立即接着用这个会话。只有确认原进程已经不在时才接管：同一台机器上该进程号不存在，或者进程号虽在但启动时间不同（进程号被别的程序用了）。无法确认时（例如数据目录由另一台机器或容器使用，或由旧版 Ogma 持有），仍然等租约到期，最长 30 秒。

## 账号

账号是 Ogma 数据目录的全局状态，不属于某个会话。

| 方法                    | 参数                                                     | 结果                                                                                                                                                                                                 |
| ----------------------- | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `_ogma/accounts/quota`  | `{providerId, account?}`                                 | 当前账号的订阅剩余百分比 `remainingPct`、`plan?`、`resetAt?` 或余额 `currency`、`remaining`、`total?`。金额按原币种，百分比未知为 -1。无接口或暂时不可读时返回 `status: unsupported / unavailable`。 |
| `_ogma/accounts/list`   | `{}`                                                     | `{ providers, accounts }`：`providers` 是 `ProviderCatalog.providers()` 的结果，含每个 provider 的登录方式和默认账号是否已配置；`accounts` 是另外的账号 `[{ providerId, account, credentialType }]`  |
| `_ogma/accounts/login`  | `{ providerId, method: "api_key" \| "oauth", account? }` | `{ providerId, account? }`                                                                                                                                                                           |
| `_ogma/accounts/logout` | `{ providerId, account? }`                               | `{}`                                                                                                                                                                                                 |

一个 provider 可以登录多个账号。不给 `account` 是它的默认账号（环境变量里的密钥也算默认账号）；给了就是另一个账号，标签由 1–32 个小写字母、数字和单个连字符组成，`default` 保留。另外的账号只用自己保存的凭据，不读环境变量。

会话用哪个账号：当前 provider 有另外的账号时，`configOptions` 多一项 `account`（`default` 或标签），改它即可；换同一 provider 的另一个模型时账号不变，换 provider 时回到默认账号。模型名里写账号用 `provider@account/model`，`fallback`、`subagentModel`、`lightModel` 和子 agent 角色都认这种写法。

登录或登出成功后，本连接上每个打开的会话都会收到一次 `config_option_update`（可选模型可能变了）。

登录过程中 agent 会向客户端发：

- 请求 `_ogma/accounts/prompt`，参数 `{ loginId, providerId, prompt }`。`prompt.type` 是 `text`、`secret`、`select`（带 `options`）或 `manual_code`。客户端回 `{ value: string }`。登录被取消时 agent 发 `$/cancel_request`。
- 通知 `_ogma/accounts/event`，参数 `{ loginId, providerId, event }`。`event.type` 是 `info`、`auth_url`（打开浏览器的地址）、`device_code` 或 `progress`。

同一次登录的请求和通知带同一个 `loginId`。

## 文件变更

记录本会话中 `write_file`、`edit_file` 的每次修改（Ogma 的变更日志，相当于检查点）。路径都是绝对路径。

| 方法                     | 参数                             | 结果                                                                                                                                                                          |
| ------------------------ | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `_ogma/changes/list`     | `{ sessionId, cursor? }`         | `{ changes: [{ changeId, path, operation: "add" \| "modify", before, after, state, timestamp, runId?, toolCallId? }], nextCursor? }`，每页 100 条，新的在前                   |
| `_ogma/changes/diff`     | `{ sessionId, changeId, full? }` | `{ diff }`：v2 的 `diff` 工具调用内容，`changes` 加 `patch: { format: "git_patch", text }`；`full` 为 `true` 时加 `before`（新文件为 `null`）和 `after`，是文件修改前后的全文 |
| `_ogma/changes/rollback` | `{ sessionId, changeId }`        | `{}`；文件在修改后又被改过时失败，文件保持原样                                                                                                                                |
| `_ogma/changes/redo`     | `{ sessionId, changeId }`        | `{}`                                                                                                                                                                          |
| `_ogma/changes/amend`    | `{ sessionId, changeId, text }`  | `{}`：把这次修改留下的文件内容换成 `text`，例如只撤掉其中一段；文件在修改后又被改过时失败                                                                                     |

`toolCallId` 与 `session/update` 里的工具调用 ID 相同。列表里的 `before`、`after` 是内容的 SHA-256（`before` 为 `null` 表示新文件），用来判断几次修改是否首尾相接。`redo` 和 `amend` 各记成一次新的修改，`runId` 沿用原来那次的，没有 `toolCallId`。会话运行中回退会失败（`-32603`）。已 `session/close` 的落盘顶层会话同样可调用 `_ogma/changes/*` 与 `_ogma/session/fork_points`，无需保持打开态。

## 分叉与压缩

两者都生成新会话，返回新的 `sessionId`。要使用它，客户端再发 `session/resume`。

| 方法                        | 参数                              | 结果                                                                                         |
| --------------------------- | --------------------------------- | -------------------------------------------------------------------------------------------- |
| `_ogma/session/fork_points` | `{ sessionId }`                   | `{ points: [{ seq, text, timestamp? }] }`：可在其前分叉的用户提示，新的在前，最多 200 条     |
| `_ogma/session/fork`        | `{ sessionId, beforeSeq?, cwd? }` | `{ sessionId }`；不给 `beforeSeq` 时复制整个会话；给了 `cwd`（绝对路径）时新会话属于那个目录 |
| `_ogma/session/compact`     | `{ sessionId, focus? }`           | `{ sessionId }`：带摘要的续接会话；会话忙时回 `-32600`                                       |

## 上下文

| 方法                  | 参数            | 结果                                              |
| --------------------- | --------------- | ------------------------------------------------- |
| `_ogma/context/usage` | `{ sessionId }` | `{ usage }`：`used`、`contextWindow` 及各部分明细 |

v2 的 `usage_update` 只带总数；这个方法给出明细。

每轮结束时，带费用和 token 的 `usage_update` 在 `state_update`（`idle`）之前发出，不等待任何计算；上下文占用（`used`、`size`）要计数，在 `idle` 之后另发一条。`_meta["dev.ogma/extensions"].tokens` 是 `{ input, output, cacheRead?, cacheWrite? }`：这个会话的 Agent 累计输入、输出与 Prompt Cache 读写 token（`cacheRead`/`cacheWrite` 大于 0 时附带）。客户端以两次之差记一轮用量；数值变小说明 Ogma 重启过，从零重新计。

## 标题、建议与旁问

| 方法                          | 参数                                   | 结果                                                                                               |
| ----------------------------- | -------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `_ogma/session/retitle`       | `{ sessionId }`                        | `{ title }`：按对话重新生成标题并保存，同时发 `session_info_update`；会话还没有对话时回 `-32600`   |
| `_ogma/session/suggest`       | `{ sessionId }`                        | `{ suggestion: string \| null }`：用户下一条最可能发的提示，没有明显的就是 `null`                  |
| `_ogma/session/side_question` | `{ sessionId, question, questionId? }` | `{ answer }`：带着对话回答一个旁路问题；不用工具，不写进会话。给了 `questionId` 时边写边发（见下） |

会话第一轮正常结束后，Ogma 自动生成标题，替换掉存储层用首条消息生成的临时标题；客户端已经改过的标题不会被替换。标题和建议用轻量模型，旁问用会话自己的模型。

旁问的流式输出：请求带 `questionId`（客户端自定，1–200 个字符，用来区分同时进行的几个旁问）时，agent 每写出一段就发通知 `_ogma/session/side_question_chunk`，参数 `{ sessionId, questionId, text }`，`text` 是新增的一段，按顺序拼接。所有片段都在响应之前发出；响应里的 `answer` 是去掉首尾空白的完整答案，以它为准。不带 `questionId` 就只有响应。客户端发 `$/cancel_request` 可中途停止，请求回 `-32800`，之后不再有片段。

标题、建议、旁问的花费计入 `budget` 的每日和每月上限，到了上限就失败。

## 回退

| 方法                   | 参数                                                                                  | 结果                                                                             |
| ---------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `_ogma/session/rewind` | `{ sessionId, beforeSeq, action: "code" \| "conversation" \| "both" \| "summarize" }` | `{ rolledBack: [changeId], conflict?: { changeId, path, message }, sessionId? }` |

`beforeSeq` 必须是 `_ogma/session/fork_points` 列出的一条提示。`code` 按从新到旧回退这条提示及之后各轮记录的文件修改；遇到冲突就停下，已回退的保持回退，其余不动，并在 `conflict` 里说明。`conversation` 等于在这条提示前分叉，返回新会话的 `sessionId`。`both` 两者都做，但代码回退有冲突时不分叉。`summarize` 把这条提示及之后的对话换成一段总结：返回新会话的 `sessionId`，这条提示之前的消息原样保留，后面跟一条总结消息（`user` 角色）；文件不动，`rolledBack` 为空，原会话也不变。总结用轻量模型（规则同压缩），期间原会话处于 `running`，可用 `$/cancel_request` 取消。会话运行时回 `-32600`。

## 模型角色与设置

| 方法                 | 参数                                         | 结果                                      |
| -------------------- | -------------------------------------------- | ----------------------------------------- |
| `_ogma/settings/get` | `{}`                                         | `{ subagentModel, lightModel, fallback }` |
| `_ogma/settings/set` | `{ subagentModel?, lightModel?, fallback? }` | 同上，为写入后的值                        |

这些写在 `~/.ogma/config.json`，对本连接的所有工作区立即生效。`subagentModel`：子 agent 的角色和调用都没指定模型时用它，没有就沿用父会话的模型。`lightModel`：生成标题和建议、压缩上下文（自动压缩、`_ogma/session/compact`、`summarize` 回退）用它，没有就用会话的模型。压缩时轻量模型如果失败，就用会话的模型重新总结，并在 stderr 记一行日志。两者传 `null` 清除。`fallback`：最多 4 个模型名，主模型在开口前失败（限流、过载、额度或余额用完、网络错误）时依次尝试。

回退发生时，agent 发通知 `_ogma/session/fallback`，参数 `{ sessionId, model }`，`model` 是实际回答的模型名。

模型请求遇到限流、过载、服务器错误、断网或长时间没有回应，并且还没说出正文时，Ogma 会自动重试：最多 6 次，间隔从 1 秒翻倍到 30 秒，服务端给了等待时间就照它的，超过 60 秒则直接失败。每次等待前发通知 `_ogma/session/retry`，参数 `{ sessionId, attempt, delayMs, error }`。配置了 `fallback` 时，先重试再换模型。

## 资源

| 方法                     | 参数                | 结果                                                                  |
| ------------------------ | ------------------- | --------------------------------------------------------------------- |
| `_ogma/resources/list`   | `{ cwd? }`          | `{ skills, instructions, roles, promptTemplates, hooks, mcpServers }` |
| `_ogma/resources/reload` | `{ cwd?, skills? }` | `{}`：重新读取技能、指令文件等                                        |

`cwd` 缺省时是 agent 启动时的工作区。`mcpServers` 只列出名称和命令或 URL，不含环境变量与请求头（可能有密钥）。编辑这些资源是文件操作：客户端改完文件后调用 `_ogma/resources/reload`。

`skills` 是 `{ directories, disabled }`，给自己管理技能的客户端用。`directories` 是要加上的技能目录的绝对路径，同名时优先于 Ogma 自己找到的。`disabled` 是停用的技能目录名，从哪里找到都不加载。设置只对这个工作区有效，保留到连接结束，省略 `skills` 时沿用上次的。有任务在运行时会报错，等空闲后重试。

### 由客户端执行的 hooks

客户端在 `initialize` 的 `capabilities._meta["dev.ogma/extensions"]` 里放 `{ "hooks": true }`，agent 就在每次工具执行前后向它发请求 `_ogma/hooks/run`。没有声明的客户端不会收到。`config.json` 里的 hooks 照常执行，并且先执行。

参数是 `{ sessionId, event, tool, arguments, result? }`：

- `event: "tool.before"`：审批通过之后、执行之前。回 `{ block: "原因" }` 就不执行，原因作为工具结果给模型看；回 `{}` 就执行。请求失败或回答的格式不对时也不执行，不会绕过客户端的检查。
- `event: "tool.after"`：执行之后，`result` 是 `{ text, isError }`，`text` 最多 65,536 个字符。回 `{ note: "文字" }` 就附在工具结果后面。请求失败只记日志。

子 agent 的调用用它所属的顶层会话的 `sessionId`。agent 不设时限，由客户端自己限制；这一轮被取消时 agent 发 `$/cancel_request`。

## worktree

| 方法                    | 参数            | 结果                                                                                      |
| ----------------------- | --------------- | ----------------------------------------------------------------------------------------- |
| `_ogma/worktree/list`   | `{ cwd }`       | `{ worktrees: [{ path, branch?, head? }] }`，主工作区在前                                 |
| `_ogma/worktree/create` | `{ cwd, name }` | `{ path, branch, created }`：在仓库旁边建 `仓库名-name`，分支 `name` 不存在时从 HEAD 新建 |

`cwd` 不在 git 仓库里或名称不合法时回 `-32600`。要在 worktree 里工作，客户端用返回的 `path` 作为 `cwd` 调 `session/new`。

### 计划审批

- `_ogma/plan/get { sessionId }` 返回 `active`、当前提案 `plan?` 和执行进度 `progress`。步骤状态由模型报告，工具记录和改动计数见 `evidence`。未分配到具体步骤的记录见 `unassigned`。
- `_ogma/plan/approve { sessionId, planId }` 仅批准空闲会话的当前版本，返回执行提示 `prompt` 与更新后的 `configOptions`。客户端另行发送提示，批准本身不触发执行，也不改变工具权限。
