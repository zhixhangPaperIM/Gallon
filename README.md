# Gallon

Windows 优先的个人 Agent 核心，提供 `gallon` CLI、本地 HTTP API、统一插件协议、SKILL 引用式加载、审批流和 HTTP/子进程 Agent 适配器。

## 快速开始

```powershell
npm install
npm run check
npm run dev -- doctor --json
npm run dev -- plugins list --json
npm run dev -- skills list --json
npm run dev -- serve
```

默认服务地址是 `http://127.0.0.1:37421`。

首次启动会创建并使用 `C:\Gallon\workspace` 作为默认工作区。设置页可以选择一个已有文件夹，或者在指定父文件夹下新建项目目录；选择结果保存到 `%APPDATA%\personal-agent\workspace.json`，重启 Gallon 后生效。任务、文件操作和多 Agent 执行都会以当前工作区作为根目录。

Windows 安装：

```powershell
npm run install:windows
```

安装脚本会运行完整检查、建立全局 `gallon` CLI（`paperim` 和 `personal-agent` 保留为兼容别名），并在桌面和开始菜单创建 `Gallon.lnk`。启动服务时会在 Windows 通知区域显示 Gallon 图标；右键图标可重启或退出 Gallon，双击图标可打开控制台。

## 多 Agent 协作

所有本机 Agent 通过 `builtin.collaboration` 使用同一条持久化协作总线。一个工作流可以排 worker、reviewer 和后续 worker 阶段；当前 Agent 提交后进入下一阶段，reviewer 可以批准交接或退回上一个 worker。消息、审核和 handoff 都写入本地事件记录。

在 **Agents → 任务调度 → 并发设置** 调整全局、工作区、单个 Agent 的并发上限和租约时长（默认 2、2、1、60 秒）。同一工作流按阶段顺序执行；不同工作流的 Codex 只读阶段可以并行。可写 Codex、HTTP 和普通子进程独占工作区。收件箱由外部人员或程序处理，不计入自动派发名额。

每次提交、通过或退回会保存检查点。打开任务详情的 **检查点与产物**，可以查看历史版本或从某次交接另开分支。分支默认暂停，不会回滚磁盘文件，也不会继承执行审批。重启时，只接续尚未领取且审批有效的阶段。写任务中断或取消后，如无法确定旧执行者已停止，在 **待核对** 中打开原任务，核对进程和产物后再解除占用。

```powershell
gallon collab agents list
gallon collab workflow create "实现并审核功能" --stages "builder:worker,reviewer:reviewer,integrator:worker"
gallon collab workflow list
gallon collab workflow inspect <workflow-id>
gallon collab scheduler --json
gallon collab recover --dry-run
gallon collab workflow status <workflow-id>
gallon collab workflow timeline <workflow-id> --after 0
gallon collab workflow fork <workflow-id> --checkpoint <checkpoint-id>
```

HTTP 接口从 `/collaboration/agents` 和 `/collaboration/workflows` 开始。完整请求示例见 [Agent Collaboration Plugin](docs/collaboration-plugin.md)。Gallon 的 Agents 页面可连接 Agent、创建工作流、提交结果、审核、退回及发送交接消息。

首页任务框可以选择 Gallon 对话模型，或把一项任务直接交给已连接的 Agent。Gallon
对话模型在“设置 → Gallon 对话模型”中选择：可以用本机 Codex++ CLI 的模型，
本机 Magpie 网关的模型，也可以用已配置的 OpenAI 兼容模型。列表按供应商分组，
可搜索供应商、模型名和模型 ID。Magpie 默认读取 `http://127.0.0.1:3425/v1/models`，
可通过 `PERSONAL_AGENT_MAGPIE_BASE_URL` 指定另一个本机网关地址；需要认证时设置
`MAGPIE_GATEWAY_KEY`。选择会保存在 `%APPDATA%\personal-agent\state.json`。
Codex++ 对话以只读权限运行；将 Codex++ 连接为 Agent 后，worker 的写入权限由
连接设置和工作流审批共同控制，reviewer 始终只读。

命令行可将当前 Codex++ 配置注册为 Agent：

```powershell
gallon collab agents register codex Codex --codex
```

在 **Agents → 模型** 或首页选中执行 Agent 后，点击模型按钮即可更改该 Agent 的模型，也可在连接时设置。保存仅影响新建任务。Codex++ 本地 CLI 可固定本机目录中的模型、使用 CLI 默认，或跟随 Gallon（对话模型不是 Codex++ 时使用 CLI 默认）。其他连接可从目录选择或输入自定义 ID；Gallon 将 ID 放在收件箱的 `stage.model` 或 HTTP / JSONL 的 `context.model` 中，由接收端决定是否采用。不会改变连接方式或自动转发到模型供应商。

注册时可附加 `--model <模型ID>`。已有连接使用 `gallon collab agents model <id> <模型ID>`；将最后一个参数换成 `--inherit` 可恢复原有行为，`--default` 则指定 Codex++ CLI 默认。HTTP 注册可传顶层 `model`，更改使用 `POST /collaboration/agents/<id>/model`，请求体为 `{"model":"模型ID"}`，传 `null` 恢复原有行为，空字符串表示 CLI 默认。工作流创建时保存各阶段的选择，审批和重试沿用该选择。

选择单个 Agent 时会创建只含一个 worker 的工作流并自动回传结果；需要独立复核时，
在 Agents 页面增加 reviewer 阶段。外部 Agent 可以通过 `tools/paperim-mcp.mjs`
使用本地协作工具。Antigravity 和 DSH 的提示词与配置模板见
[外部 Agent 接入](docs/external-agent-prompts.md) 和 [接入配置](docs/integration-configs.md)。

模型配置使用 OpenAI 兼容接口：

```powershell
$env:PERSONAL_AGENT_MODEL_BASE_URL = "https://api.example.com/v1"
$env:PERSONAL_AGENT_MODEL = "your-model"
$env:PERSONAL_AGENT_API_KEY = "..."
gallon task run "请给出当前项目的结构建议"
```

没有选择或配置可用模型时，插件任务仍可离线运行；模型任务会返回明确错误。

## 直接调用插件

```powershell
gallon task run "列出当前目录" `
  --plugin builtin.files `
  --action file.list `
  --input '{"path":"."}'
```

需要写入或执行命令时，任务会进入 `waiting_approval`：

```powershell
gallon task approve <task-id>
gallon task reject <task-id>
```

## HTTP API

```powershell
Invoke-RestMethod http://127.0.0.1:37421/health
Invoke-RestMethod http://127.0.0.1:37421/plugins
Invoke-RestMethod http://127.0.0.1:37421/tasks `
  -Method Post `
  -ContentType "application/json" `
  -Body '{"instruction":"列出当前目录","pluginId":"builtin.files","action":"file.list","input":{"path":"."}}'
```

## 目录与配置

- 默认工作区：`C:\Gallon\workspace`
- 工作区选择：`%APPDATA%\personal-agent\workspace.json`
- 项目插件：`.personal-agent/plugins`
- 用户插件：`%APPDATA%\personal-agent\plugins`
- 状态文件：`%APPDATA%\personal-agent\state.json`
- 默认 SKILL 根目录：`%USERPROFILE%\.codex\skills`
- 可用环境变量见 `gallon --help`

插件必须带有 `plugin.json`，核心只发现和启用显式允许的外部插件。全局 SKILL 只读发现，默认 allowlist 在 `src/config.ts` 中定义，也可以通过 `PERSONAL_AGENT_SKILL_ALLOWLIST` 覆盖。

## 当前边界

本地 MCP 桥支持普通工具和可选的 Tasks 轮询、用户表单审批与取消，见 [接入配置](docs/integration-configs.md)。浏览器、语音和媒体仍需配置对应适配器；完整 A2A 与专用 DSH 执行适配器未内置。
