# Plugin Protocol

外部插件目录必须包含 `plugin.json`：

```json
{
  "id": "example.echo",
  "version": "0.1.0",
  "kind": "tool",
  "displayName": "Echo",
  "entry": "external",
  "capabilities": ["echo"],
  "approval": {
    "echo": "none"
  }
}
```

`entry` 目前用于描述来源。内置插件由核心注册运行时；外部插件的发现、allowlist 和 manifest 校验已完成，真正的运行时由后续连接器实现。

插件类型：

- `tool`：一次具体操作。
- `skill`：指导和上下文。
- `agent`：远程或子进程 Agent。
- `connector`：外部软件或服务。

审批由核心统一处理，插件不能自行绕过。
