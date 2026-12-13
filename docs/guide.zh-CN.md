# Ogma 中文导读

Ogma 是智能体引擎，负责调用模型、执行工具和保存会话。它有自己的终端界面，也能通过 ACP v2 给 Versta 等客户端使用。

```text
cli        启动入口，ACP v1/v2、RPC 和终端命令都从这里接入
  ├─ tui       终端界面，只显示状态和处理输入
  ├─ host      共享主机的发现、启动和连接
  └─ runtime   按项目组装：模型、工具、权限、子任务、插件
       ├─ core      Agent 执行循环、工具登记、上下文
       ├─ provider  各家模型的请求和流解析
       ├─ tools     文件、命令、搜索、MCP、LSP
       └─ storage   SQLite，放在单独的 Worker 线程
protocol / client-core   RPC 的消息类型和客户端共用逻辑
```

## 从哪里读

1. [core/src/index.ts](../packages/core/src/index.ts) 开头的 `Agent` 注释，再看 `enqueuePrompt`、`drain`、`run`、`cancel`。
2. [tool-registry.ts](../packages/core/src/tool-registry.ts) 和 `Agent.executeTool`：工具怎样登记、审批和执行。
3. [runtime/src/index.ts](../packages/runtime/src/index.ts) 的 `Runtime.open`：一个项目怎样组装起来。
4. [worker.mjs](../packages/storage/src/worker.mjs) 的 `append` 和 `acquireLease`：事件和租约。
5. [acp-v2.ts](../packages/cli/src/acp-v2.ts) 登记了哪些方法，再看 [acp-v2-prompt.ts](../packages/cli/src/acp-v2-prompt.ts) 怎样收下一条消息。

每类代码在哪个文件，见[架构说明](architecture.md)的“代码位置”表。想从零学起，看[教程](../tutorial/README.md)。

## 沿源码走一遍

- **发送。** `createPromptHandler` 用幂等键查重，`Agent.enqueuePrompt` 先把消息存进数据库，`drain` 取出交给 `run`。`run` 拿到租约，写入用户消息，请求才返回 `messageId`。
- **取消。** `Agent.cancel` 发出信号并清空队列。`run` 收尾写下 `run.end`，再释放租约。收到取消不等于已经停下。
- **恢复。** `session/resume` 重新打开会话。需要历史时，`replay` 从数据库分页读取事件，用实时更新同一套翻译再发一遍。

## 关键取舍

| 决定                 | 得到什么                         | 代价                       |
| -------------------- | -------------------------------- | -------------------------- |
| 执行状态只归 `Agent` | 排队、插话、取消的先后在一处看清 | 文件比较长                 |
| SQLite 放进 Worker   | 写数据库不阻塞界面和模型流       | 每次访问都要跨线程传消息   |
| 会话用带编号的租约   | 旧进程醒来也写不进被接管的会话   | 每次写事件都要在事务里校验 |
| 结果未知时不自动重做 | 不会重复执行有副作用的命令       | 需要用户检查后决定         |
| 同进程插件视为可信   | 插件简单，调用快                 | 不能隔离恶意插件           |
