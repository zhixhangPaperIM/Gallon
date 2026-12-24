# 外部 Agent 接入配置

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
