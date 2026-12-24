#!/usr/bin/env node

const API = process.env.PAPERIM_API_BASE_URL || "http://127.0.0.1:37421";
const readline = await import("node:readline");
const version = "2026-07-28";
const ext = "io.modelcontextprotocol/tasks";
const info = {name:"paperim-collaboration",version:"0.2.0"};
const enabled = process.env.GALLON_MCP_TASKS !== "0";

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
        requestId: { type: "string", description:"重复创建时使用相同的请求 ID。" },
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
    inputSchema: { type: "object", required: ["workflowId"], properties: { workflowId: { type: "string" } } },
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

function taskResult(w, approval, creating = false) {
  const handle = w.taskHandle;
  if (!handle) throw new Error("Gallon did not persist the task handle");
  const base = { resultType:creating?"task":"complete",taskId:handle.id,createdAt:handle.createdAt,
    lastUpdatedAt:w.updatedAt < handle.createdAt ? handle.createdAt : w.updatedAt,ttlMs:null,pollIntervalMs:1500 };
  if (w.status === "cancelled") return {...base,status:"cancelled"};
  if (w.status === "completed" || w.status === "failed") {
    return {...base,status:"completed",result:{resultType:"complete",...result(w),isError:w.status==="failed"}};
  }
  if (handle.form && w.dispatch === "waiting_approval" && w.approvalId) {
    const input = {...base,status:"input_required",statusMessage:"等待用户确认 Gallon 执行计划"};
    if (approval) {
      input.inputRequests = {[approval.id]:{method:"elicitation/create",params:{mode:"form",
        message:`请核对 Gallon 的工作目录、权限和命令，再决定是否允许执行：\n${JSON.stringify(approval.preview,null,2)}`,
        requestedSchema:{type:"object",properties:{approve:{type:"boolean",title:"批准此执行计划"}},required:["approve"]}}}};
    }
    return input;
  }
  return {...base,status:"working",statusMessage:w.dispatch === "waiting_approval" ? "请在 Gallon 中审批" : w.dispatch ?? w.status};
}

async function handleTask(method, params) {
  if (!/^mcp_[a-f0-9]{20}$/.test(params.taskId)) throw new Error("Invalid taskId");
  const route = `/collaboration/handles/${params.taskId}`;
  if (method === "tasks/cancel") {
    await api(route,{action:"cancel"});
    return {resultType:"complete"};
  }
  let {workflow,approval} = await api(route);
  if (approval && workflow.taskHandle.form && Date.parse(approval.expiresAt) <= Date.now()) {
    await api(route,{action:"refresh",approvalId:approval.id});
    ({workflow,approval} = await api(route));
  }
  if (method === "tasks/get") return taskResult(workflow,approval);
  const answers = params.inputResponses;
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) throw new Error("Expected inputResponses");
  const answer = approval && answers[approval.id];
  if (answer && workflow.taskHandle.form) {
    if (!["accept","decline","cancel"].includes(answer.action) ||
        (answer.action === "accept" && typeof answer.content?.approve !== "boolean")) throw new Error("Invalid approval response");
    await api(route,{action:answer.action==="accept" && answer.content.approve === true ? "approve":"decline",approvalId:approval.id});
  }
  return {resultType:"complete"};
}

async function call(name, args = {}, task = false, form = false) {
  switch (name) {
    case "paperim_list_agents":
      return result(await api("/collaboration/agents"));
    case "paperim_create_workflow":
      return result(await api("/collaboration/workflows", {
        instruction: args.instruction,
        requestId: args.requestId,
        stages: args.stages,
      }));
    case "paperim_get_workflow":
      return result(await api(`/collaboration/workflows/${encodeURIComponent(args.workflowId)}`));
    case "paperim_start_workflow": {
      const flow = await api(`/collaboration/workflows/${encodeURIComponent(args.workflowId)}/start`, task ? {task,form} : {});
      const approval = task && flow.approvalId ? await api(`/approvals/${encodeURIComponent(flow.approvalId)}`) : undefined;
      return task ? taskResult(flow,approval,true) : result(flow);
    }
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

function error(id, message, code = -32000, data) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message, data } })}\n`);
}

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of input) {
  if (!line.trim()) continue;
  let request;
  try {
    request = JSON.parse(line);
    if (request.id == null) continue;
    const meta = request.params?._meta ?? {};
    const requested = meta["io.modelcontextprotocol/protocolVersion"];
    const caps = meta["io.modelcontextprotocol/clientCapabilities"];
    const modern = requested === version;
    const supportsTasks = enabled && modern && caps?.extensions?.[ext] != null;
    const finish = value => reply(request.id,modern ? {resultType:"complete",...value} : value);
    if (requested && !modern) {
      error(request.id,"Unsupported protocol version",-32022,{supported:[version],requested});
    } else if (modern && (!caps || typeof caps !== "object" || Array.isArray(caps))) {
      error(request.id,"Missing client capabilities",-32602);
    } else if (request.method === "server/discover") {
      reply(request.id,{resultType:"complete",supportedVersions:[version],capabilities:{tools:{},
        ...(enabled ? {extensions:{[ext]:{}}} : {})},_meta:{"io.modelcontextprotocol/serverInfo":info}});
    } else if (["tasks/get","tasks/update","tasks/cancel"].includes(request.method)) {
      if (!supportsTasks) error(request.id,"Missing required client capability",-32021,{requiredCapabilities:{extensions:{[ext]:{}}}});
      else finish(await handleTask(request.method,request.params));
    } else if (request.method === "initialize") {
      reply(request.id, {
        protocolVersion: ["2024-11-05","2025-03-26","2025-06-18","2025-11-25"].includes(request.params?.protocolVersion)
          ? request.params.protocolVersion : "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: info,
      });
    } else if (request.method === "notifications/initialized") {
      // Notification: no response.
    } else if (request.method === "tools/list") {
      finish({ tools });
    } else if (request.method === "tools/call") {
      finish(await call(request.params?.name, request.params?.arguments || {},supportsTasks,caps?.elicitation?.form != null));
    } else if (request.method === "ping") {
      finish({});
    } else {
      error(request.id, `Unsupported MCP method: ${request.method}`, -32601);
    }
  } catch (e) {
    error(request?.id ?? null, e instanceof Error ? e.message : String(e));
  }
}
