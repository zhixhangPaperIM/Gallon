# Agent Protocol

## HTTP Agent

请求：

```json
{
  "taskId": "task_123",
  "instruction": "执行任务",
  "context": {},
  "capabilities": ["read.files"]
}
```

## Process Agent JSONL

stdin 首行：

```json
{"type":"start","taskId":"task_123","instruction":"执行任务"}
```

stdout 可以发送：

```json
{"type":"event","event":"progress","data":{"percent":50}}
{"type":"result","result":{"ok":true}}
```

失败：

```json
{"type":"error","message":"原因"}
```

进程适配器默认禁用 shell，带有超时、取消、退出码和 stderr 处理。
