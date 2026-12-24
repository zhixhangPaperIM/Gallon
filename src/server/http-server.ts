import http from "node:http";
import { URL, fileURLToPath } from "node:url";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { redact } from "../util.js";
import { createWorkspaceProject, getWorkspaceStatus, pickWorkspaceDirectory, selectWorkspace } from "../workspace.js";

const source = fileURLToPath(new URL("../../frontend/", import.meta.url));
const webRoot = existsSync(path.join(source,"index.html")) ? source : fileURLToPath(new URL("../../../frontend/",import.meta.url));
const assets = new Map([["/", "text/html"],["/index.html", "text/html"],["/styles.css", "text/css"],["/app.js", "text/javascript"],["/mark.svg","image/svg+xml"]]);
import type { CollaborationStageRole, PersonalAgentConfig } from "../types.js";
import { Orchestrator } from "../core/orchestrator.js";

async function readJson(request: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 2_000_000) throw new Error("Request too large");
    chunks.push(Buffer.from(chunk));
  }
  if (chunks.length === 0) return {};
  const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("JSON body must be an object");
  return value as Record<string, unknown>;
}

function writeJson(response: http.ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify(redact(value)));
}

function routeParts(url: string): string[] {
  return new URL(url, "http://127.0.0.1").pathname
    .split("/")
    .filter(Boolean)
    .map((part) => decodeURIComponent(part));
}

export function createHttpServer(
  config: PersonalAgentConfig,
  orchestrator: Orchestrator,
): http.Server {
  return http.createServer(async (request, response) => {
    try {
      const method = request.method ?? "GET";
      const parts = routeParts(request.url ?? "/");
      const query = new URL(request.url ?? "/", "http://127.0.0.1").searchParams;

      const local = `127.0.0.1:${request.socket.localPort}`;
      const origin = request.headers.origin;
      const host = request.headers.host;
      response.setHeader("cache-control","no-store");
      response.setHeader("x-content-type-options", "nosniff");
      response.setHeader("referrer-policy", "no-referrer");
      if (host !== local && host !== `localhost:${request.socket.localPort}`) return writeJson(response,403,{error:"Local host only"});
      if (origin && origin !== `http://${host}` && origin !== "http://127.0.0.1:4173") return writeJson(response,403,{error:"Untrusted origin"});
      if (request.headers["sec-fetch-site"] === "cross-site") return writeJson(response,403,{error:"Cross-site request"});
      if (origin) {
        response.setHeader("access-control-allow-origin",origin);
        response.setHeader("access-control-allow-methods","GET,POST,DELETE,OPTIONS");
        response.setHeader("access-control-allow-headers","content-type");
        response.setHeader("vary","Origin");
      }
      if (method === "OPTIONS") { response.writeHead(204); response.end(); return; }
      if (method === "POST" && !/^application\/json(?:;|$)/i.test(request.headers["content-type"] ?? "")) {
        return writeJson(response,415,{error:"Expected application/json"});
      }
      const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
      if (method === "GET" && assets.has(pathname)) {
        const bytes = await readFile(path.join(webRoot,pathname === "/" ? "index.html" : pathname.slice(1)));
        response.writeHead(200,{"content-type":`${assets.get(pathname)}; charset=utf-8`,
          "content-security-policy":"default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'"});
        response.end(bytes); return;
      }
      if (method === "POST" && pathname === "/collaboration/examples") {
        const service = orchestrator.collaboration;
        const templates = [["outline","整理"],["check","复核"],["format","排版"]];
        const result = [];
        for (const [script,name] of templates) {
          const endpoint = process.execPath;
          const args = [path.resolve(webRoot,"../examples/agents/",script+".mjs")];
          const id = "paperim-example-" + script;
          const existing = service.listAgents().find(a=>a.id===id);
          if (existing && (existing.endpoint !== endpoint || existing.protocol !== "process" || JSON.stringify(existing.metadata?.args)!==JSON.stringify(args))) throw new Error("Example id conflict");
          result.push(existing ?? await service.registerAgent({id,name,protocol:"process",endpoint,metadata:{args}}));
        }
        return writeJson(response,200,result);
      }
      if (method === "GET" && pathname === "/tasks") return writeJson(response,200,orchestrator.getTasks().reverse().slice(0,100).map(({id,instruction,status,updatedAt,approvalId,action})=>({id,instruction:instruction.slice(0,200),status,updatedAt,approvalId,action})));
      if (method === "GET" && parts.length === 2 && parts[0] === "approvals") {
        const approval = orchestrator.approvals.get(parts[1]);
        return approval ? writeJson(response,200,approval) : writeJson(response,404,{error:"Approval not found"});
      }
      if (method === "GET" && parts.length === 1 && parts[0] === "health") {
        return writeJson(response, 200, { ok: true, service: "Gallon" });
      }
      if (method === "GET" && pathname === "/workspace") {
        return writeJson(response, 200, await getWorkspaceStatus(config.homeDir, config.workspace));
      }
      if (method === "POST" && pathname === "/workspace/select") {
        const body = await readJson(request);
        await selectWorkspace(config.homeDir, String(body.path ?? ""));
        return writeJson(response, 200, await getWorkspaceStatus(config.homeDir, config.workspace));
      }
      if (method === "POST" && pathname === "/workspace/pick") {
        const body = await readJson(request);
        const selected = await pickWorkspaceDirectory(
          typeof body.initial === "string" ? body.initial : config.workspace,
        );
        return writeJson(response, 200, selected ? { cancelled: false, path: selected } : { cancelled: true });
      }
      if (method === "POST" && pathname === "/workspace/projects") {
        const body = await readJson(request);
        await createWorkspaceProject(
          config.homeDir,
          String(body.parent ?? ""),
          String(body.name ?? ""),
        );
        return writeJson(response, 201, await getWorkspaceStatus(config.homeDir, config.workspace));
      }
      if (method === "GET" && parts.length === 1 && parts[0] === "doctor") {
        return writeJson(response, 200, await orchestrator.doctor());
      }
      if (method === "GET" && parts.length === 1 && parts[0] === "conversation-model") {
        return writeJson(response, 200, await orchestrator.conversationModelOptions());
      }
      if (method === "POST" && parts.length === 1 && parts[0] === "conversation-model") {
        return writeJson(response, 200, { selected: await orchestrator.setConversationModel(await readJson(request)) });
      }
      if (method === "GET" && parts.length === 1 && parts[0] === "plugins") {
        return writeJson(response, 200, orchestrator.registry.list());
      }
      if (method === "GET" && parts.length === 1 && parts[0] === "skills") {
        const plugins = orchestrator.registry.list().filter((plugin) => plugin.kind === "skill");
        return writeJson(response, 200, plugins);
      }
      if (method === "GET" && parts.length === 1 && parts[0] === "agents") {
        return writeJson(response, 200, orchestrator.registry.list()
          .filter((plugin) => plugin.kind === "agent"));
      }
      if (method === "GET" && parts.length === 2
        && parts[0] === "collaboration" && parts[1] === "agents") {
        return writeJson(response, 200, orchestrator.collaboration.listAgents());
      }
      if (method === "GET" && parts.length === 4
        && parts[0] === "collaboration" && parts[1] === "agents" && parts[3] === "inbox") {
        return writeJson(response, 200, orchestrator.collaboration.getInbox(parts[2]));
      }
      if (method === "POST" && parts.length === 3
        && parts[0] === "collaboration" && parts[1] === "agents" && parts[2] === "register") {
        const body = await readJson(request);
        return writeJson(response, 201, await orchestrator.collaboration.registerAgent({
          id: String(body.id ?? ""),
          name: String(body.name ?? ""),
          endpoint: typeof body.endpoint === "string" ? body.endpoint : undefined,
          protocol: body.protocol === "http" || body.protocol === "process" || body.protocol === "local" || body.protocol === "codex"
            ? body.protocol
            : "local",
          capabilities: Array.isArray(body.capabilities) ? body.capabilities.map(String) : undefined,
          metadata: body.metadata && typeof body.metadata === "object"
            ? body.metadata as Record<string, unknown>
            : undefined,
        }));
      }
      if (method === "POST" && parts.length === 3
        && parts[0] === "collaboration" && parts[1] === "agents" && parts[2] === "test") {
        const body = await readJson(request);
        return writeJson(response, 200, await orchestrator.collaboration.testAgentEndpoint(
          String(body.endpoint ?? ""),
        ));
      }
      if (method === "POST" && parts.length === 4
        && parts[0] === "collaboration" && parts[1] === "agents" && parts[3] === "heartbeat") {
        return writeJson(response, 200, await orchestrator.collaboration.heartbeat(parts[2]));
      }
      if (method === "DELETE" && parts.length === 3
        && parts[0] === "collaboration" && parts[1] === "agents") {
        await orchestrator.collaboration.removeAgent(parts[2]);
        return writeJson(response, 200, { ok: true });
      }
      if (method === "GET" && parts.length === 2
        && parts[0] === "collaboration" && parts[1] === "workflows") {
        return writeJson(response, 200, orchestrator.collaboration.listWorkflows());
      }
      if (method === "POST" && parts.length === 2
        && parts[0] === "collaboration" && parts[1] === "workflows") {
        const body = await readJson(request);
        if (Array.isArray(body.stages) && body.stages.some(s => !s || (s.role != null && !["worker","reviewer"].includes(s.role)))) throw new Error("Invalid stage role");
        const stages = Array.isArray(body.stages)
          ? body.stages.map((stage) => {
            const item = stage as Record<string, unknown>;
            return {
              agentId: String(item.agentId ?? ""),
              role: item.role === "worker" || item.role === "reviewer" || item.role === "custom"
                ? item.role as CollaborationStageRole
                : undefined,
              instruction: typeof item.instruction === "string" ? item.instruction : undefined,
              input: item.input,
            };
          })
          : [];
        return writeJson(response, 201, await orchestrator.collaboration.createWorkflow({
          instruction: String(body.instruction ?? ""),
          stages,
          metadata: body.metadata && typeof body.metadata === "object"
            ? body.metadata as Record<string, unknown>
            : undefined,
        }));
      }
      if (parts[0] === "collaboration" && parts[1] === "workflows" && parts.length >= 3) {
        const key = parts[2], op = parts[3], c = orchestrator.collaboration;
        const workflow = c.getWorkflow(key);
        if (!workflow) return writeJson(response,404,{error:"Workflow not found"});
        if (method === "GET") {
          if (parts.length === 3) return writeJson(response,200,workflow);
          if (parts.length === 4 && op === "events") return writeJson(response,200,c.getEvents(key));
          if (parts.length === 4 && op === "messages") return writeJson(response,200,c.getMessages(key));
        }
        if (method === "POST") {
          const body = await readJson(request);
          if (parts.length === 4) {
            if (op === "cancel") return writeJson(response,200,orchestrator.cancelCollaboration(key));
            if (op === "retry") { c.retry(key); return writeJson(response,202,await orchestrator.startCollaboration(key)); }
            if (op === "start") return writeJson(response,202,await orchestrator.startCollaboration(key));
            if (op === "approve") {
              if (typeof body.approvalId !== "string" || !body.approvalId) throw new Error("approvalId is required");
              return writeJson(response,202,await orchestrator.startCollaboration(key, body.approvalId));
            }
            if (op === "messages") return writeJson(response,201,await c.sendMessage(key,{
              fromAgentId: String(body.fromAgentId ?? ""), toAgentId: typeof body.toAgentId === "string" ? body.toAgentId : undefined, data:body.data,
            }));
          }
          const action = parts[5];
          if (parts.length === 6 && op === "stages" && (action === "submit" || action === "approve" || action === "reject")) {
            const stage = workflow.stages.find(t => t.id === parts[4]);
            if ((stage?.attempt ?? 1)>1 && typeof body.revision !== "number") throw new Error("Stale workflow: revision is required on repeat attempts");
            const after = c.transition(key,parts[4],action,action === "submit" ? body.result : body.review,
              String(body.agentId ?? ""),undefined,typeof body.revision === "number" ? body.revision : undefined);
            return writeJson(response,200,after.status === "active" ? await orchestrator.startCollaboration(key) : after);
          }
        }
      }
      if (method === "POST" && parts.length === 1 && parts[0] === "tasks") {
        const body = await readJson(request);
        const task = await orchestrator.createTask({
          instruction: String(body.instruction ?? ""),
          pluginId: typeof body.pluginId === "string" ? body.pluginId : undefined,
          action: typeof body.action === "string" ? body.action : undefined,
          input: body.input,
        });
        if (query.get("async") === "1") {
          void orchestrator.runTask(task.id).catch(() => console.error("Task failed",task.id));
          return writeJson(response,202,task);
        }
        return writeJson(response, 202, await orchestrator.runTask(task.id));
      }
      if (parts[0] === "tasks" && parts.length >= 2) {
        const taskId = parts[1];
        if (method === "GET" && parts.length === 2) {
          const task = orchestrator.getTask(taskId);
          return task ? writeJson(response, 200, task) : writeJson(response, 404, { error: "Not found" });
        }
        if (method === "GET" && parts.length === 3 && parts[2] === "events") {
          if (query.get("stream") === "1") {
            response.writeHead(200, {
              "content-type": "text/event-stream",
              "cache-control": "no-cache",
              connection: "keep-alive",
            });
            for (const event of orchestrator.getEvents(taskId)) {
              response.write(`data: ${JSON.stringify(redact(event))}\n\n`);
            }
            const unsubscribe = orchestrator.events.subscribe(taskId, (event) => {
              response.write(`data: ${JSON.stringify(redact(event))}\n\n`);
            });
            response.on("close", unsubscribe);
            return;
          }
          return writeJson(response, 200, orchestrator.getEvents(taskId));
        }
        if (method === "POST" && parts.length === 3 && parts[2] === "approve") {
          return writeJson(response, 200, await orchestrator.approveTask(taskId));
        }
        if (method === "POST" && parts.length === 3 && parts[2] === "reject") {
          return writeJson(response, 200, await orchestrator.rejectTask(taskId));
        }
        if (method === "POST" && parts.length === 3 && parts[2] === "cancel") {
          return writeJson(response, 200, await orchestrator.cancelTask(taskId));
        }
      }
      if (method === "POST" && parts[0] === "agents" && parts.length === 3 && parts[2] === "invoke") {
        const body = await readJson(request);
        const task = await orchestrator.createTask({
          instruction: String(body.instruction ?? ""),
          pluginId: parts[1] === "process"
            ? "builtin.process-agent"
            : "builtin.http-agent",
          action: parts[1] === "process" ? "agent.process.invoke" : "agent.http.invoke",
          input: body,
        });
        return writeJson(response, 202, await orchestrator.runTask(task.id));
      }
      return writeJson(response, 404, { error: "Route not found" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = /Unknown collaboration|Unknown task|not found/i.test(message) ? 404 :
        /stage owner|already|current active|conflict|stale|expired|active or retryable|requires approval|assigned adapter|EEXIST/i.test(message) ? 409 :
        /too large/i.test(message) ? 413 : /EACCES|EPERM|ENOSPC|EIO/.test(message) ? 500 : 400;
      if (!response.headersSent) return writeJson(response,status,{ error:message, code: {404:"NOT_FOUND",409:"CONFLICT",413:"TOO_LARGE",500:"STORAGE_ERROR",400:"INVALID_INPUT"}[status] });
      response.end();
    }
  });
}

export async function serve(
  config: PersonalAgentConfig,
  orchestrator: Orchestrator,
): Promise<http.Server> {
  if (config.host !== "127.0.0.1") throw new Error("PaperIM only listens on 127.0.0.1");
  const server = createHttpServer(config, orchestrator);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => resolve());
  });
  try { orchestrator.collaboration.recover(); } catch (error) { server.close(); throw error; }
  return server;
}
