# 外部 Agent 接入配置

## 异步执行（可选）

`tools/paperim-mcp.mjs` 保留旧版 `initialize` 和普通 `tools/call`。支持 2026-07-28 的客户端可用 `server/discover` 查询扩展。在每次请求的 `params._meta` 中提供：

```json
{
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {
    "extensions": { "io.modelcontextprotocol/tasks": {} },
    "elicitation": { "form": {} }
  }
}
```

用 `paperim_create_workflow` 创建工作流，`paperim_start_workflow` 启动并取得 `taskId`。按 `pollIntervalMs` 调用 `tasks/get`。返回 `input_required` 时，向用户展示 `inputRequests` 内的计划；把用户的实际表单响应作为 `tasks/update` 的 `inputResponses`，键为当前审批编号。旧编号不会批准新计划。未声明表单能力时在 Gallon 界面审批。`tasks/cancel` 请求取消，随后用 `tasks/get` 确认状态。任务执行失败在 `completed` 的 `result.isError` 中表达。仅支持轮询，不推送订阅。

桥接进程重启后可继续查询同一 `taskId`。未声明 Tasks 或为桥接器设置 `GALLON_MCP_TASKS=0` 时，启动工具返回普通工作流结果。参考 [Tasks 2026-07-28](https://tasks.extensions.modelcontextprotocol.io/specification/2026-07-28/tasks)。

以下模板只包含连接方式和本地 PaperIM 地址，不包含任何密钥。把
`<PAPERIM_REPO_ABSOLUTE_PATH>` 替换为仓库的绝对路径；Windows JSON 字符串中的
反斜杠需要写成 `\\`。

## Antigravity：本地 PaperIM MCP stdio

将下面内容放入 Antigravity 的 MCP server 配置，并替换绝对路径占位符：

```json
{
  "mcpServers": {
    "paperim-local": {
      "command": "node",
      "args": [
        "<PAPERIM_REPO_ABSOLUTE_PATH>\\\\tools\\\\paperim-mcp.mjs"
      ],
      "env": {
        "PAPERIM_API_BASE_URL": "http://127.0.0.1:37421"
      }
    }
  }
}
```

## DeepSeek Harness / DSH：本地 PaperIM MCP stdio

按 DSH 当前配置文件的 MCP server 字段使用下面模板；如果宿主把
`mcpServers` 命名为 `servers`，只映射这一层字段名，保持 `command`、`args`、
`transport` 和 `env` 的含义不变：

```json
{
  "mcpServers": {
    "paperim-local": {
      "transport": "stdio",
      "command": "node",
      "args": [
        "<PAPERIM_REPO_ABSOLUTE_PATH>\\\\tools\\\\paperim-mcp.mjs"
      ],
      "env": {
        "PAPERIM_API_BASE_URL": "http://127.0.0.1:37421"
      }
    }
  }
}
```

## Grok Bot：远程 MCP 占位，当前不接

Grok Bot 当前不连接本地 bridge，也不启用远程 MCP。下面只是未来远程接入的
占位模板，保持禁用状态，不要填入密钥：

```yaml
remote_mcp:
  paperim:
    endpoint: "<REMOTE_PAPERIM_MCP_ENDPOINT>"
    enabled: false
    status: "当前不接入"
```

启用前必须先确认远程 MCP 的实际 endpoint、认证方式和 PaperIM 审批链；在此之前
不要把 `enabled` 改为 `true`，也不要用本地 `tools/paperim-mcp.mjs` 代替远程
占位。

## 连接后的最低检查

Antigravity 或 DSH 接入后，先确认能列出 PaperIM Agent，再用一个可撤销的测试
workflow 验证以下字段能被返回和持续读取：

- `workflowId`
- 当前 `stageId`
- worker 执行结果
- reviewer 审核状态
- 审核通过后的 handoff/message

任何审批预览、审批等待或审核拒绝都必须保留在 PaperIM 流程中，不能通过外部
Agent 的直接回复绕过。
