# ACP 一致性测试（acp-tck）· 2026-12-11

工具：[`agentclientprotocol/acp-tck`](https://github.com/agentclientprotocol/acp-tck) v0.5.0（schema revision `3ea94133…`），由 `uvx` 运行。被测：`node dist/ogma.mjs --acp`，临时 `--home`，离线 fixture 模型（`scripts/acp-tck-fixture/`，provider `fixture`，模型 `m`）。

命令（先 `pnpm build`）：

```bash
node scripts/acp-tck.mjs --protocol-version 2 --report-json v2.json
node scripts/acp-tck.mjs --protocol-version 1 --report-json v1.json
```

脚本给出 `--cancel-prompt`、`--subagent-prompt`、`--subagent-cancel-prompt`，fixture 按提示里的标记调用工具：`[terminal]` 启动 `sleep 600`，`[subagent]` 委派一个子 agent，`[subagent-slow]` 委派一个 120 秒的子 agent，`write TEXT` 写 `out.txt`，其余原样回显。

## 结果

| 运行                           | PASS | FAIL | SKIPPED | 判定           |
| ------------------------------ | ---- | ---- | ------- | -------------- |
| v1，改动前（main，旧 fixture） | 61   | 20   | 69      | NOT CONFORMANT |
| v1，改动后                     | 59   | 2    | 73      | CONFORMANT     |
| v2                             | 176  | 0    | 120     | CONFORMANT     |
| v2，第二轮（2026-12-12）       | 186  | 0    | 110     | CONFORMANT     |
| v1，第二轮（2026-12-12）       | 59   | 2    | 73      | CONFORMANT     |
| v2，第三轮（2026-12-12）       | 186  | 0    | 110     | CONFORMANT     |
| v1，第三轮（2026-12-12）       | 59   | 2    | 73      | CONFORMANT     |
| v2，第四轮（2026-12-12）       | 186  | 0    | 110     | CONFORMANT     |
| v1，第四轮（2026-12-12）       | 59   | 2    | 73      | CONFORMANT     |
| v2，第五轮（2026-12-12）       | 186  | 0    | 110     | CONFORMANT     |
| v1，第五轮（2026-12-12）       | 59   | 2    | 73      | CONFORMANT     |
| v2，第六轮（2026-12-12）       | 186  | 0    | 110     | CONFORMANT     |
| v1，第六轮（2026-12-12）       | 59   | 2    | 73      | CONFORMANT     |

分层（v2 第一轮）：MANDATORY 30/0/4，CAPABILITY 102/0/82，ADVISORY 38/0/28，INFORMATIONAL 6/0/6（PASS/FAIL/SKIPPED）。

分层（v2 第二轮）：MANDATORY 30/0/4，CAPABILITY 109/0/75，ADVISORY 39/0/27，INFORMATIONAL 8/0/4。

## 第二轮：会话设置与 elicitation（2026-12-12）

本轮 v2 新增：客户端的 MCP 服务器（stdio、HTTP）、`additionalDirectories`、`systemPrompt`（`append`、`override`）都已声明并实现；`ask_user` 在客户端声明 `elicitation.form` 时改为 `elicitation/create`；子 agent 的事件不再经过会排除计划模式会话的插件总线（改用 `Runtime.observe`）。

与第一轮相比的变化：

- 由 SKIPPED 变为 PASS（12 项）：`ACP-ADDDIRS-001/202/203`、`ACP-MCP-201/202/204`、`ACP-SESSION-006`、`ACP-SYSPROMPT-001/002/003/202`。`ACP-MCP-203` 两轮都是 PASS。
- 由 PASS 变为 SKIPPED（1 项）：`ACP-ADDDIRS-204`，它只检查“未声明 `additionalDirectories` 时忽略该字段”，现在已声明，所以不适用。
- TCK v0.5.0 没有 elicitation 的测试，`ask_user` 的映射只由 `tests/acp-v2-setup.test.ts` 覆盖。

v1 第二轮结果与第一轮相同（v1 代码未改；本轮改动的核心与运行时代码不影响 v1 的行为）。

## 第三轮：Versta 需要的 `_ogma/*` 补充（2026-12-12）

这一轮只加了 `_ogma/*` 扩展方法、一个 `account` 配置项（只在当前 provider 有另外的账号时出现）和一个 `_ogma/session/fallback` 通知，标准 ACP 方法的行为没有变。TCK 结果与第二轮相同：v2 186 PASS / 0 FAIL / 110 SKIPPED；v1 59 / 2 / 73，两个 FAIL 仍是 `ACP-ERROR-003`、`ACP-SESSION-004`（见下）。`packages/cli/src/acp.ts` 无改动。新方法由 `tests/acp-v2-versta.test.ts` 与 `tests/provider-accounts.test.ts` 覆盖，TCK 不测扩展方法。

## 第四轮：轻量模型压缩、撤回并总结、旁问流式（2026-12-12）

只改 `_ogma/*` 扩展和压缩所用的模型，标准 ACP 方法没有变，两个版本的结果都与第三轮相同；v1 的两个 FAIL 仍是 `ACP-ERROR-003`、`ACP-SESSION-004`。`packages/cli/src/acp.ts` 无改动。

## 第五轮：运行中的会话（2026-12-12）

改了 `session/prompt` 的取消、配置项 `mode` 的范围、权限请求与回答的 `_meta`，新增 `_ogma/session/steer`，并改了会话租约的接管。两个版本的结果都与第四轮相同；v1 的两个 FAIL 仍是 `ACP-ERROR-003`、`ACP-SESSION-004`。`packages/cli/src/acp.ts` 无改动。TCK 没有覆盖排队提示的撤回，这一项由 `tests/acp-v2-control.test.ts` 验证。

## 第六轮：`web_search`（2026-12-12）

新增 `web_search` 工具并在 ACP v2 将其类型映射为 `fetch`；标准 ACP 方法行为未变。依次重跑两版 TCK：v2 186 PASS / 0 FAIL / 110 SKIPPED（CONFORMANT）；v1 的 2 个 FAIL 仍是 `ACP-ERROR-003`、`ACP-SESSION-004`，`packages/cli/src/acp.ts` 无改动。

## v1 前后的差别

v1 代码（`packages/cli/src/acp.ts`）没有改。差别来自两处：

- 路由器（SDK `agentProtocolRouter`）：`ACP-ERROR-005`（初始化前的请求回 `-32600`）由 FAIL 变 PASS。这是计划中接受的边界变化。
- fixture：模型声明支持图片，`ACP-PROMPTCAP-001` 由 FAIL 变 PASS；`--subagent-prompt` 改为很快结束的子任务，v1 没有 `subagent_update`，15 项 `ACP-SUBAGENT-*` 从超时 FAIL 变为 SKIPPED（TCK 未见到子会话宣告）。这些不代表 v1 行为变化。

v1 仍有的 2 项（ADVISORY，v1 不改，按规则保留）：

- `ACP-ERROR-003`：未知会话的 `-32002` 没有 `data.sessionId`。
- `ACP-SESSION-004`：不连接客户端传来的 MCP 服务器（README 已说明）。

## v2 首轮失败与处理

首轮 v2 有 31 项 FAIL，全部已修：

| 要求                                                         | 原因                                                               | 处理                                                                |
| ------------------------------------------------------------ | ------------------------------------------------------------------ | ------------------------------------------------------------------- |
| `ACP-ADDDIRS-204`                                            | 未声明 `additionalDirectories` 却拒绝该字段                        | 忽略该字段并写 stderr 日志                                          |
| `ACP-CLOSE-003`、`ACP-DELETE-002`                            | close/delete 未知会话回 `-32002`                                   | 改为幂等，回空结果                                                  |
| `ACP-META-204`                                               | `_meta` 键 `ogma` 没有命名空间                                     | 改为 `dev.ogma/extensions`                                          |
| `ACP-PROMPTCAP-001`                                          | fixture 模型未声明支持图片                                         | fixture 声明 `supportsImages`                                       |
| `ACP-LIST-208`、`ACP-LIST-209`                               | `session/set_title` 后没有 `session_info_update`；加上后又晚于响应 | 先发通知并冲刷，再回响应                                            |
| `ACP-RESUME-214`                                             | resume 没有发 `session_info_update`                                | 在当前状态快照前发送                                                |
| `ACP-SUBAGENT-011/012/013`                                   | 子会话的任务以 `user_message` 报告                                 | 改为 `session_message`，`senderSessionId` 为父会话                  |
| 其余 `ACP-SUBAGENT-*`、`ACP-RESUME-223..226`、`ACP-LIST-004` | `--subagent-prompt` 的子任务要跑 120 秒，超过 TCK 的 30 秒轮次上限 | fixture 分开 `[subagent]`（快）和 `[subagent-slow]`（慢，用于取消） |

## SKIPPED 的主要原因（v2 第一轮；第二轮见上）

都是未声明的能力或本 fixture 不产生的场景，不是失败：

- 未声明：`session.options`（12）、`session.fork`（7）、`session.archive`（6）、`auth.status` 与 `authMethods`（8，Ogma 账号走 `_ogma/accounts/*`）。第一轮还有 `additionalDirectories`（3）、`systemPrompt`（2）、`mcp.stdio`/`mcp.http`（3），第二轮已声明。
- fixture 只有一个模型，没有可切换的 `model` 值（4）。
- 部分轮次 TCK 的探测提示没有触发工具或权限请求（约 9）；工具调用级取消能力只在子 agent 调用上声明，一般工具没有（2）。
- 无 `cursor_update`、提示建议、skill、trace `_meta`（unstable 或未实现的可选项）。

## 未验证

- 与 Versta（Go 客户端）的实际对接。
- 真实模型下的 v2 会话（所有运行都用 fixture）。
- 真实编辑器的 elicitation 表单（只用 SDK 客户端测过）；HTTP 传输的 MCP 服务器（TCK 的 `ACP-MCP-*` 与自测只用了 stdio 和参数校验）。
