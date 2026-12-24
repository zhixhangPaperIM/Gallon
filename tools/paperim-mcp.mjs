#!/usr/bin/env node

const API = process.env.PAPERIM_API_BASE_URL || "http://127.0.0.1:37421";
const readline = await import("node:readline");

const tools = [
  {
    name: "paperim_list_agents",
    description: "列出 PaperIM 协作总线中的本机 Agent。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "paperim_create_workflow",
    description: "创建 Agent 工作流。可只安排 worker；多阶段时按 worker/reviewer 交替排列。",
    inputSchema: {
      type: "object",
      required: ["instruction", "stages"],
      properties: {
        instruction: { type: "string" },
        stages: {
          type: "array",
          items: {
            type: "object",
            required: ["agentId", "role"],
            properties: {
              agentId: { type: "string" },
              role: { type: "string", enum: ["worker", "reviewer"] },
              instruction: { type: "string" },
            },
          },
        },
      },
    },
  },
  {
    name: "paperim_get_workflow",
    description: "读取工作流、阶段状态、审核意见和交接结果。",
    inputSchema: { type: "object", required: ["workflowId"], properties: { workflowId: { type: "string" } } },
  },
  {
    name: "paperim_start_workflow",
    description: "启动工作流。若包含 HTTP/JSON 或 JSONL Agent，会先返回审批预览。",
    inputSchema: { type: "object", required: ["workflowId"], properties: { workflowId: { type: "string" }, approvalId: { type: "string" } } },
  },
  {
    name: "paperim_get_workflow_events",
    description: "读取工作流审计事件。",
    inputSchema: { type: "object", required: ["workflowId"], properties: { workflowId: { type: "string" } } },
  },
  {
    name: "paperim_get_workflow_messages",
    description: "读取 Agent 之间的普通消息、审核消息和 handoff 消息。",
    inputSchema: { type: "object", required: ["workflowId"], properties: { workflowId: { type: "string" } } },
  },
  {
    name: "paperim_send_message",
    description: "向工作流中的某个 Agent 或全组发送消息。",
    inputSchema: {
      type: "object",
      required: ["workflowId", "data"],
      properties: {
        workflowId: { type: "string" },
        toAgentId: { type: "string" },
        data: {},
      },
    },
  },
  {
    name: "paperim_cancel_workflow",
    description: "取消活动工作流。",
    inputSchema: { type: "object", required: ["workflowId"], properties: { workflowId: { type: "string" } } },
  },
];

async function api(path, body, method = body === undefined ? "GET" : "POST") {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(150_000),
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || `PaperIM API ${response.status}`);
  return payload;
}

function result(value) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

async function call(name, args = {}) {
  switch (name) {
    case "paperim_list_agents":
      return result(await api("/collaboration/agents"));
    case "paperim_create_workflow":
      return result(await api("/collaboration/workflows", {
        instruction: args.instruction,
        stages: args.stages,
      }));
    case "paperim_get_workflow":
      return result(await api(`/collaboration/workflows/${encodeURIComponent(args.workflowId)}`));
    case "paperim_start_workflow":
      return result(await api(`/collaboration/workflows/${encodeURIComponent(args.workflowId)}/start`, args.approvalId
        ? { approvalId: args.approvalId }
        : {}));
    case "paperim_get_workflow_events":
      return result(await api(`/collaboration/workflows/${encodeURIComponent(args.workflowId)}/events`));
    case "paperim_get_workflow_messages":
      return result(await api(`/collaboration/workflows/${encodeURIComponent(args.workflowId)}/messages`));
    case "paperim_send_message":
      return result(await api(`/collaboration/workflows/${encodeURIComponent(args.workflowId)}/messages`, {
        fromAgentId: args.fromAgentId || "@user",
        toAgentId: args.toAgentId,
        data: args.data,
      }));
    case "paperim_cancel_workflow":
      return result(await api(`/collaboration/workflows/${encodeURIComponent(args.workflowId)}/cancel`, {}));
    default:
      throw new Error(`Unknown PaperIM tool: ${name}`);
  }
}

function reply(id, value) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result: value })}\n`);
}

function error(id, message, code = -32000) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`);
}

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of input) {
  if (!line.trim()) continue;
  let request;
  try {
    request = JSON.parse(line);
    if (request.method === "initialize") {
      reply(request.id, {
        protocolVersion: request.params?.protocolVersion || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "paperim-collaboration", version: "0.1.0" },
      });
    } else if (request.method === "notifications/initialized") {
      // Notification: no response.
    } else if (request.method === "tools/list") {
      reply(request.id, { tools });
    } else if (request.method === "tools/call") {
      reply(request.id, await call(request.params?.name, request.params?.arguments || {}));
    } else if (request.method === "ping") {
      reply(request.id, {});
    } else {
      error(request.id, `Unsupported MCP method: ${request.method}`, -32601);
    }
  } catch (e) {
    error(request?.id ?? null, e instanceof Error ? e.message : String(e));
  }
}
