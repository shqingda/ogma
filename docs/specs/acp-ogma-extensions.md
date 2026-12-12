# ACP v2 的 Ogma 扩展方法

`ogma --acp` 在客户端请求协议版本 2（或更高）时走 v2（`packages/cli/src/acp-v2*.ts`，官方 SDK `@agentclientprotocol/sdk` 2.14.0，schema `schema-v2.0.0-beta.6`）。下列 `_ogma/*` 方法是 Ogma 自己的功能，给 Versta 等客户端用；标准 ACP 客户端可以忽略。

## 发现

`initialize` 结果的 `capabilities._meta["dev.ogma/extensions"]`：

```json
{ "version": 1, "methods": ["_ogma/accounts/list", "..."] }
```

`methods` 列出本版实现的全部方法。未列出的方法回 `-32601`。参数错误回 `-32602`；其他失败回 `-32603`，`message` 是 Ogma 的错误文字。带 `sessionId` 的方法只接受本连接上用 `session/new` 或 `session/resume` 打开的顶层会话：未知会话回 `-32002`（`data.sessionId`），子会话回 `-32602`。所有请求都可以用 `$/cancel_request` 取消。

## 账号

账号是 Ogma 数据目录的全局状态，不属于某个会话。

| 方法                    | 参数                                                     | 结果                                                                                                                                                                                                |
| ----------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `_ogma/accounts/list`   | `{}`                                                     | `{ providers, accounts }`：`providers` 是 `ProviderCatalog.providers()` 的结果，含每个 provider 的登录方式和默认账号是否已配置；`accounts` 是另外的账号 `[{ providerId, account, credentialType }]` |
| `_ogma/accounts/login`  | `{ providerId, method: "api_key" \| "oauth", account? }` | `{ providerId, account? }`                                                                                                                                                                          |
| `_ogma/accounts/logout` | `{ providerId, account? }`                               | `{}`                                                                                                                                                                                                |

一个 provider 可以登录多个账号。不给 `account` 是它的默认账号（环境变量里的密钥也算默认账号）；给了就是另一个账号，标签由 1–32 个小写字母、数字和单个连字符组成，`default` 保留。另外的账号只用自己保存的凭据，不读环境变量。

会话用哪个账号：当前 provider 有另外的账号时，`configOptions` 多一项 `account`（`default` 或标签），改它即可；换同一 provider 的另一个模型时账号不变，换 provider 时回到默认账号。模型名里写账号用 `provider@account/model`，`fallback`、`subagentModel`、`lightModel` 和子 agent 角色都认这种写法。

登录或登出成功后，本连接上每个打开的会话都会收到一次 `config_option_update`（可选模型可能变了）。

登录过程中 agent 会向客户端发：

- 请求 `_ogma/accounts/prompt`，参数 `{ loginId, providerId, prompt }`。`prompt.type` 是 `text`、`secret`、`select`（带 `options`）或 `manual_code`。客户端回 `{ value: string }`。登录被取消时 agent 发 `$/cancel_request`。
- 通知 `_ogma/accounts/event`，参数 `{ loginId, providerId, event }`。`event.type` 是 `info`、`auth_url`（打开浏览器的地址）、`device_code` 或 `progress`。

同一次登录的请求和通知带同一个 `loginId`。

## 文件变更

记录本会话中 `write_file`、`edit_file` 的每次修改（Ogma 的变更日志，相当于检查点）。路径都是绝对路径。

| 方法                     | 参数                      | 结果                                                                                                                               |
| ------------------------ | ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `_ogma/changes/list`     | `{ sessionId, cursor? }`  | `{ changes: [{ changeId, path, operation: "add" \| "modify", state, timestamp, runId?, toolCallId? }], nextCursor? }`，每页 100 条 |
| `_ogma/changes/diff`     | `{ sessionId, changeId }` | `{ diff }`：v2 的 `diff` 工具调用内容，`changes` 加 `patch: { format: "git_patch", text }`                                         |
| `_ogma/changes/rollback` | `{ sessionId, changeId }` | `{}`；文件在修改后又被改过时失败，文件保持原样                                                                                     |
| `_ogma/changes/redo`     | `{ sessionId, changeId }` | `{}`                                                                                                                               |

`toolCallId` 与 `session/update` 里的工具调用 ID 相同。会话运行中回退会失败（`-32603`）。

## 分叉与压缩

两者都生成新会话，返回新的 `sessionId`。要使用它，客户端再发 `session/resume`。

| 方法                        | 参数                        | 结果                                                                                     |
| --------------------------- | --------------------------- | ---------------------------------------------------------------------------------------- |
| `_ogma/session/fork_points` | `{ sessionId }`             | `{ points: [{ seq, text, timestamp? }] }`：可在其前分叉的用户提示，新的在前，最多 200 条 |
| `_ogma/session/fork`        | `{ sessionId, beforeSeq? }` | `{ sessionId }`；不给 `beforeSeq` 时复制整个会话                                         |
| `_ogma/session/compact`     | `{ sessionId, focus? }`     | `{ sessionId }`：带摘要的续接会话；会话忙时失败                                          |

## 上下文

| 方法                  | 参数            | 结果                                              |
| --------------------- | --------------- | ------------------------------------------------- |
| `_ogma/context/usage` | `{ sessionId }` | `{ usage }`：`used`、`contextWindow` 及各部分明细 |

v2 的 `usage_update` 只带总数；这个方法给出明细。

## 标题、建议与旁问

| 方法                          | 参数                      | 结果                                                                                             |
| ----------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------ |
| `_ogma/session/retitle`       | `{ sessionId }`           | `{ title }`：按对话重新生成标题并保存，同时发 `session_info_update`；会话还没有对话时回 `-32600` |
| `_ogma/session/suggest`       | `{ sessionId }`           | `{ suggestion: string \| null }`：用户下一条最可能发的提示，没有明显的就是 `null`                |
| `_ogma/session/side_question` | `{ sessionId, question }` | `{ answer }`：带着对话回答一个旁路问题；不用工具，不写进会话                                     |

会话第一轮正常结束后，Ogma 自动生成标题，替换掉存储层用首条消息生成的临时标题；客户端已经改过的标题不会被替换。标题和建议用轻量模型，旁问用会话自己的模型。

## 回退

| 方法                   | 参数                                                                   | 结果                                                                             |
| ---------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `_ogma/session/rewind` | `{ sessionId, beforeSeq, action: "code" \| "conversation" \| "both" }` | `{ rolledBack: [changeId], conflict?: { changeId, path, message }, sessionId? }` |

`beforeSeq` 必须是 `_ogma/session/fork_points` 列出的一条提示。`code` 按从新到旧回退这条提示及之后各轮记录的文件修改；遇到冲突就停下，已回退的保持回退，其余不动，并在 `conflict` 里说明。`conversation` 等于在这条提示前分叉，返回新会话的 `sessionId`。`both` 两者都做，但代码回退有冲突时不分叉。会话运行时回 `-32600`。

## 模型角色与设置

| 方法                 | 参数                                         | 结果                                      |
| -------------------- | -------------------------------------------- | ----------------------------------------- |
| `_ogma/settings/get` | `{}`                                         | `{ subagentModel, lightModel, fallback }` |
| `_ogma/settings/set` | `{ subagentModel?, lightModel?, fallback? }` | 同上，为写入后的值                        |

这些写在 `~/.ogma/config.json`，对本连接的所有工作区立即生效。`subagentModel`：子 agent 的角色和调用都没指定模型时用它，没有就沿用父会话的模型。`lightModel`：生成标题和建议用它，没有就用会话的模型。两者传 `null` 清除。`fallback`：最多 4 个模型名，主模型在开口前失败（限流、过载、额度或余额用完、网络错误）时依次尝试。

回退发生时，agent 发通知 `_ogma/session/fallback`，参数 `{ sessionId, model }`，`model` 是实际回答的模型名。

## 资源

| 方法                     | 参数       | 结果                                                                  |
| ------------------------ | ---------- | --------------------------------------------------------------------- |
| `_ogma/resources/list`   | `{ cwd? }` | `{ skills, instructions, roles, promptTemplates, hooks, mcpServers }` |
| `_ogma/resources/reload` | `{ cwd? }` | `{}`：重新读取技能、指令文件等                                        |

`cwd` 缺省时是 agent 启动时的工作区。`mcpServers` 只列出名称和命令或 URL，不含环境变量与请求头（可能有密钥）。编辑这些资源是文件操作：客户端改完文件后调用 `_ogma/resources/reload`。

## worktree

| 方法                    | 参数            | 结果                                                                                      |
| ----------------------- | --------------- | ----------------------------------------------------------------------------------------- |
| `_ogma/worktree/list`   | `{ cwd }`       | `{ worktrees: [{ path, branch?, head? }] }`，主工作区在前                                 |
| `_ogma/worktree/create` | `{ cwd, name }` | `{ path, branch, created }`：在仓库旁边建 `仓库名-name`，分支 `name` 不存在时从 HEAD 新建 |

`cwd` 不在 git 仓库里或名称不合法时回 `-32600`。要在 worktree 里工作，客户端用返回的 `path` 作为 `cwd` 调 `session/new`。
