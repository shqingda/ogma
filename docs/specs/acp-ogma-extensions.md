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

| 方法                    | 参数                                           | 结果                                                                                          |
| ----------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `_ogma/accounts/list`   | `{}`                                           | `{ providers }`：`ProviderCatalog.providers()` 的结果，含每个 provider 的登录方式和是否已配置 |
| `_ogma/accounts/login`  | `{ providerId, method: "api_key" \| "oauth" }` | `{ providerId }`                                                                              |
| `_ogma/accounts/logout` | `{ providerId }`                               | `{}`                                                                                          |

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
