import type { CollaborationAgent as Agent, CollaborationWorkflow as Workflow, CollaborationStage as Stage,
  CollaborationMessage, CollaborationMessageType, CollaborationStageRole, StageCheckpoint } from "../types.js";
import { StateStore, processExists, type StateFile } from "../state/store.js";
import { access, blocked, defaultLimits, enqueue, event, parseLimits, queue, schedulerSnapshot } from "./scheduler.js";
import { id, sha256, redact } from "../util.js";
import { listCodexCliModels, validateCodexModel, type CodexModelCatalog } from "../model/provider.js";

export type RegisterCollaborationAgentInput = Pick<Agent, "id" | "name" | "protocol" | "endpoint" | "metadata" | "capabilities"> & { model?: unknown };
export interface CreateCollaborationWorkflowInput {
  instruction: string;
  stages: Array<{ agentId: string; role?: CollaborationStageRole; instruction?: string; input?: unknown }>;
  metadata?: Record<string, unknown>;
  requestId?: string;
}
export const maxAttempts = 3;
const now = () => new Date().toISOString();
function validRequestId(value?: string) {
  if (value !== undefined && (typeof value !== "string" || !/^[\w:.-]{1,128}$/.test(value))) throw new Error("Invalid requestId");
}
function clearDispatch(w: Workflow) {
  delete w.dispatchId; delete w.lease; delete w.dispatch;
  delete w.queuedAt; delete w.queueSeq;
}
function closeHandle(s: StateFile, w: Workflow) {
  if (!w.taskHandle) return;
  (s.closedHandles ??= {})[w.taskHandle.id] = structuredClone(w);
  delete w.taskHandle;
}
function verifyLater(s: StateFile, w: Workflow, cwd: string, reason: string) {
  if (!w.dispatchId || w.lease?.access === "read") return;
  w.verification = {dispatchId:w.dispatchId,workspace:w.lease?.workspace ?? cwd,reason,since:now()};
  event(s,w.id,"workspace.verification_required",w.verification);
}
function validLease(w: Workflow, dispatchId: string) {
  return w.status === "active" && w.dispatchId === dispatchId && w.lease && Date.parse(w.lease.expiresAt) > Date.now();
}
function message(s: StateFile, workflowId: string, fromAgentId: string, toAgentId: string | undefined,
  type: CollaborationMessageType, data: unknown): CollaborationMessage {
  const entry = { id: id("message"), workflowId, fromAgentId, toAgentId, type, data, createdAt: now() };
  s.collaborationMessages.push(entry);
  event(s, workflowId, "message.sent", { messageId: entry.id, fromAgentId, toAgentId, type });
  return entry;
}
function findAgent(s: StateFile, key: string) {
  const agent = s.collaborationAgents.find(a => a.id === key);
  if (!agent) throw new Error(`Unknown collaboration Agent: ${key}`);
  return agent;
}
function findWorkflow(s: StateFile, key: string) {
  const workflow = s.collaborationWorkflows.find(w => w.id === key);
  if (!workflow) throw new Error(`Unknown collaboration workflow: ${key}`);
  return workflow;
}
function busy(s: StateFile, agentId: string) {
  return s.collaborationWorkflows.some(w => ["active", "failed"].includes(w.status) && w.stages.some(t => t.agentId === agentId));
}
function target(endpoint: string) {
  const url = new URL(endpoint);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Use an HTTP(S) endpoint without credentials, query or fragment");
  }
  return url.href;
}
function content(value: unknown) {
  if (value == null || (typeof value === "string" && !value.trim())) throw new Error("A result or review is required");
  if (Buffer.byteLength(JSON.stringify(value)) > 512_000) throw new Error("Result too large; pass artifact references instead");
}
function current(w: Workflow, key = w.currentStageId) {
  const stage = w.stages.find(t => t.id === key);
  if (w.status !== "active" || !stage || stage.id !== w.currentStageId || stage.status !== "active") {
    throw new Error("Only the current active stage can be changed");
  }
  return stage;
}
function touch(w: Workflow) { w.updatedAt = now(); w.revision = (w.revision ?? 0) + 1; }
function fail(s: StateFile, w: Workflow, stage: Stage, reason: string) {
  w.status = "failed"; clearDispatch(w);
  stage.status = "failed"; stage.error = reason; stage.updatedAt = now();
  event(s, w.id, "stage.failed", { stageId: stage.id, agentId: stage.agentId, attempt: stage.attempt, error: reason });
  touch(w);
}
function plan(s: StateFile, w: Workflow, cwd: string) {
  return { workflowId: w.id, instruction: w.instruction, cwd, maxAttempts, parent:w.parent,
    stages: w.stages.map(t => {
      const a = findAgent(s, t.agentId);
      return { stageId: t.id, agentId: a.id, name: a.name, protocol: a.protocol,
        endpoint: a.endpoint ?? (a.protocol === "codex" ? "Configured local Codex CLI" : undefined),
        args: a.metadata?.args, model: t.model,
        sandbox: a.protocol === "codex" ? (t.role === "reviewer" || a.metadata?.sandbox !== "workspace-write"
          ? "read-only" : "workspace-write") : undefined,
        capabilities: a.capabilities,
        role: t.role, instruction: t.instruction, input: t.input };
    }) };
}
function authorize(s: StateFile, w: Workflow, cwd: string, approvalId?: string) {
  const preview = plan(s,w,cwd);
  if (!preview.stages.some(t => t.protocol !== "local")) return true;
  const hash = sha256(preview);
  let a = s.approvals.find(item => item.id === w.approvalId && item.taskId === w.id
    && item.pluginId === "builtin.collaboration" && item.action === "collaboration.workflow.run");
  if (a && (a.status === "pending" || a.status === "approved") &&
      (!(Date.parse(a.expiresAt) > Date.now()) || a.parameterHash !== hash)) {
    a.status = "expired";
    event(s,w.id,"approval.expired",{approvalId:a.id});
  }
  if (approvalId) {
    if (!a || a.id !== approvalId || a.status !== "pending") throw new Error("Approval is expired or changed; request a new preview");
    a.status = "approved";
    event(s,w.id,"approval.approved",{approvalId});
  }
  if (a?.status === "approved") return true;
  if (a?.status !== "pending") {
    a = { id:id("approval"),taskId:w.id,pluginId:"builtin.collaboration",action:"collaboration.workflow.run",
      risk:"high",status:"pending",preview:redact(preview),parameterHash:hash,createdAt:now(),
      expiresAt:new Date(Date.now()+600_000).toISOString() };
    s.approvals.push(a); w.approvalId = a.id;
    event(s,w.id,"approval.required",{approvalId:a.id});
    touch(w);
  }
  w.dispatch = "waiting_approval";
  delete w.queueSeq; delete w.queuedAt;
  return false;
}

export class CollaborationService {
  private readonly owner = id("scheduler");
  constructor(
    private readonly state: StateStore,
    private readonly listCodexModels: () => Promise<CodexModelCatalog> = listCodexCliModels,
  ) {}
  private async agentModel(protocol: Agent["protocol"], value: unknown) {
    if (value === null) return undefined;
    if (protocol === "codex") return validateCodexModel(value, this.listCodexModels);
    if (typeof value !== "string" || !/^[a-zA-Z0-9_][a-zA-Z0-9_.:@/-]{0,199}$/.test(value.trim()) || value.includes("..")) {
      throw new Error("Invalid Agent model ID");
    }
    return value.trim();
  }
  async setAgentModel(key: string, value: unknown) {
    const current = this.listAgents().find(a => a.id === key);
    if (!current) throw new Error(`Unknown collaboration Agent: ${key}`);
    // Catalog lookup can run a subprocess; never hold the state lock while waiting.
    const model = await this.agentModel(current.protocol, value);
    return this.state.transaction(s => {
      const agent = findAgent(s, key);
      if (agent.protocol !== current.protocol) throw new Error("Stale Agent connection");
      if (model === undefined) delete agent.model;
      else agent.model = model;
      event(s, "__registry__", "agent.model.changed", { agentId: key, model: model ?? null });
      return agent;
    });
  }
  listAgents() { return this.state.getCollaborationAgents().map(a => {
    if (a.status === "online" && (!a.lastSeenAt || Date.now() - Date.parse(a.lastSeenAt) > 120_000)) a.status = "unknown";
    return a;
  }); }
  listWorkflows() { return this.state.getCollaborationWorkflows(); }
  getWorkflow(key: string) { return this.state.getCollaborationWorkflow(key); }
  getMessages(key: string) { return this.state.getCollaborationMessages(key); }
  getEvents(key: string) { return this.state.getCollaborationEvents(key); }
  taskHandle(taskId:string) {
    const s = this.state.snapshot();
    if (!/^mcp_[a-f0-9]{20}$/.test(taskId)) throw new Error("Unknown task");
    const w = s.closedHandles?.[taskId] ?? s.collaborationWorkflows.find(item=>item.taskHandle?.id === taskId);
    if (!w) throw new Error("Unknown task");
    return w;
  }
  artifact(key: string, artifactId: string) {
    const s = this.state.snapshot(), w = findWorkflow(s,key);
    if (!(w.checkpoints?.some(point => point.artifactId === artifactId) || w.stages.some(stage => stage.artifact?.id === artifactId))
      || !Object.hasOwn(s.artifacts ?? {},artifactId)) throw new Error("Artifact not found");
    return s.artifacts![artifactId];
  }
  fork(key: string, checkpointId: string) {
    return this.state.transaction(s => {
      const source = findWorkflow(s,key);
      const point = source.checkpoints?.find(p => p.id === checkpointId);
      if (!point?.nextStageId) throw new Error("Choose a checkpoint with a remaining stage");
      const from = source.stages.findIndex(t => t.id === point.stageId);
      const index = source.stages.findIndex(t => t.id === point.nextStageId);
      if (from < 0 || index < 0 || !Object.hasOwn(s.artifacts ?? {},point.artifactId)) throw new Error("Checkpoint data not found");
      const previous = source.stages[from], value = s.artifacts![point.artifactId];
      const artifact = {id:point.artifactId, version:point.version, digest:sha256(value)};
      const review = point.action === "submit" ? undefined :
        (s.collaborationMessages.find(m => m.workflowId === key && m.type === "review" &&
          (m.data as {artifact?:{id?:string}}).artifact?.id === point.artifactId)?.data as {review?:unknown})?.review;
      const workflowId = id("workflow"), time = now();
      const stages = source.stages.map((t,i):Stage => {
        findAgent(s,t.agentId);
        return {id:id("stage"),workflowId,index:i,agentId:t.agentId,role:t.role,instruction:t.instruction,model:t.model,
          input:t.input,createdAt:time,updatedAt:time,attempt:1,
          status:i < index ? t.role === "worker" ? "submitted" : "approved" : i === index ? "active" : "pending"};
      });
      for (const saved of source.checkpoints!.slice(0,source.checkpoints!.indexOf(point)+1)) {
        const i = source.stages.findIndex(t => t.id === saved.stageId);
        if (i < 0 || i >= index) continue;
        const item = stages[i], output = s.artifacts![saved.artifactId];
        if (saved.action === "submit") {
          item.result = output;
          item.artifact = {id:saved.artifactId,version:saved.version,digest:sha256(output)};
        } else if (item.role === "reviewer") {
          item.status = saved.action === "approve" ? "approved" : "rejected";
          item.review = (s.collaborationMessages.find(m => m.workflowId === key && m.type === "review" &&
            (m.data as {artifact?:{id?:string}}).artifact?.id === saved.artifactId)?.data as {review?:unknown})?.review;
          item.decision = {action:saved.action,reviewer:item.agentId,artifactId:saved.artifactId,version:saved.version,at:saved.at};
        }
      }
      stages[index].handoff = {previousStageId:stages[from].id,previousAgentId:previous.agentId,previousResult:value,artifact,review};
      if (point.action === "reject") stages[index].artifact = artifact;
      const w:Workflow = {id:workflowId,instruction:source.instruction,createdAt:time,updatedAt:time,revision:1,
        parent:{workflowId:key,checkpointId,artifactId:artifact.id,digest:artifact.digest},status:"active",dispatch:"paused",currentStageId:stages[index].id,stages};
      s.collaborationWorkflows.push(w);
      event(s,w.id,"workflow.forked",{...w.parent,stageId:w.currentStageId,artifactId:point.artifactId});
      return w;
    });
  }
  scheduler(cwd: string) { return schedulerSnapshot(this.state.snapshot(), cwd); }
  configure(settings: Record<string, unknown>) {
    return this.state.transaction(s => {
      s.scheduler = parseLimits(settings,s.scheduler);
      event(s,"__registry__","scheduler.configured",s.scheduler);
      return s.scheduler;
    });
  }
  recoveryPreview(cwd: string) {
    const s = this.state.snapshot();
    return s.collaborationWorkflows.filter(w => w.status === "active" || w.verification || w.status === "failed").map(w => {
      const a = s.approvals.find(item => item.id === w.approvalId);
      const action = w.verification ? "verify" : w.status === "failed" ? "retry" :
        w.dispatchId ? w.lease && processExists(w.lease.pid) && Date.parse(w.lease.expiresAt)>Date.now()
          ? "running" : w.lease?.access === "read" ? "retry" : "verify" :
        w.dispatch === "queued" || w.dispatch === "running" ?
          a?.status === "approved" && Date.parse(a.expiresAt)>Date.now() && a.parameterHash === sha256(plan(s,w,cwd))
            ? "resume" : "waiting_approval" : w.dispatch ?? "paused";
      return {workflowId:w.id,stageId:w.currentStageId,action,checkpoint:w.checkpoints?.at(-1)?.id,verification:w.verification};
    });
  }
  confirmStopped(key: string, dispatchId: string) {
    return this.state.transaction(s => {
      const w = findWorkflow(s,key);
      if (!w.verification || w.verification.dispatchId !== dispatchId) throw new Error("Stale verification");
      delete w.verification; touch(w);
      event(s,key,"workspace.verified",{dispatchId});
      return w;
    });
  }
  getInbox(key: string) {
    const agents = this.listAgents();
    if (!agents.some(a => a.id === key)) throw new Error("Unknown collaboration Agent");
    return this.listWorkflows().filter(w => w.status === "active" && (w.dispatch === "waiting_agent" ||
      (!w.dispatch && w.stages.every(t => agents.find(a=>a.id===t.agentId)?.protocol === "local")))).flatMap(workflow => {
      const stage = workflow.stages.find(t => t.id === workflow.currentStageId && t.agentId === key && t.status === "active");
      if (!stage) return [];
      return [{ workflow, stage, messages: this.getMessages(workflow.id).filter(m => !m.toAgentId || m.toAgentId === key) }];
    });
  }
  async registerAgent(input: RegisterCollaborationAgentInput) {
    const key = input.id.trim(), name = input.name.trim(), protocol = input.protocol ?? "local";
    if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,79}$/.test(key) || !name || name.length > 60) throw new Error("Invalid Agent id or name");
    if (!["local", "http", "process", "codex"].includes(protocol)) throw new Error("Invalid protocol");
    const command = input.endpoint?.trim();
    if (protocol !== "local" && protocol !== "codex" && !command) throw new Error("Agent endpoint or command is required");
    if ((protocol === "local" || protocol === "codex") && command) {
      throw new Error(protocol === "codex" ? "Codex Agents use the configured local Codex CLI" : "Inbox agents do not take endpoints");
    }
    const args = input.metadata?.args ?? [];
    if (!Array.isArray(args) || args.length > 128 || args.some(a => typeof a !== "string" || a.includes("\0"))) throw new Error("args must be a string array");
    const model = input.model === undefined ? undefined : await this.agentModel(protocol, input.model);
    const agent: Agent = { id: key, name, protocol, model,
      endpoint: protocol === "http" ? target(command!) : protocol === "codex" ? undefined : command,
      status: "unknown", capabilities: input.capabilities ?? [],
      metadata: protocol === "process" ? { args }
        : protocol === "codex" ? { sandbox: input.metadata?.sandbox === "workspace-write" ? "workspace-write" : "read-only" }
          : undefined };
    return this.state.transaction(s => {
      if (s.collaborationAgents.some(a => a.id === key)) throw new Error("Agent id already registered");
      s.collaborationAgents.push(agent); event(s, "__registry__", "agent.registered", { agentId: key, name, protocol }); return agent;
    });
  }
  async removeAgent(key: string) {
    this.state.transaction(s => {
      findAgent(s,key);
      if (busy(s,key)) throw new Error("Agent belongs to an active or retryable workflow");
      s.collaborationAgents = s.collaborationAgents.filter(a => a.id !== key);
      event(s, "__registry__", "agent.removed", { agentId: key });
    });
  }
  async heartbeat(key: string, online = true) {
    return this.state.transaction(s => {
      const a = findAgent(s,key); a.status = online ? "online" : "offline";
      if (online) a.lastSeenAt = now(); return a;
    });
  }
  async testAgentEndpoint(endpoint: string) {
    const url = target(endpoint);
    try {
      const r = await fetch(url, { method: "GET", signal: AbortSignal.timeout(4500), redirect: "manual" });
      await r.body?.cancel();
      return { reachable: r.ok, status: r.status };
    } catch (e) { return { reachable: false, error: (e as Error).message }; }
  }
  async createWorkflow(input: CreateCollaborationWorkflowInput) {
    if (!input.instruction?.trim()) throw new Error("instruction is required");
    if (!Array.isArray(input.stages) || input.stages.length < 1 || input.stages.length > 64) throw new Error("Expected 1–64 stages");
    validRequestId(input.requestId);
    return this.state.transaction(s => {
      const hash = input.requestId ? sha256(input) : undefined;
      const existing = input.requestId && s.collaborationWorkflows.find(w => w.requestId === input.requestId);
      if (existing) {
        if (existing.requestHash !== hash) throw new Error("Conflicting workflow requestId");
        return existing;
      }
      const key = id("workflow"), time = now();
      const stages = input.stages.map((item,index): Stage => {
        const agent = findAgent(s,item.agentId);
        const expected = index % 2 ? "reviewer" : "worker";
        if (item.role !== undefined && item.role !== expected) throw new Error("Alternate worker and reviewer stages, starting with a worker");
        if (expected === "reviewer") {
          const prev = findAgent(s,input.stages[index-1].agentId);
          if (prev.id === agent.id || (prev.endpoint && prev.protocol === agent.protocol && prev.endpoint === agent.endpoint
            && JSON.stringify(prev.metadata?.args) === JSON.stringify(agent.metadata?.args))) {
            throw new Error("Reviewer must be a different Agent from the previous worker");
          }
        }
        // The approved plan and all subsequent attempts use the same model, even after settings change.
        const model = agent.model ?? (agent.protocol === "codex"
          ? (s.conversationModel?.provider === "codex-cli" ? s.conversationModel.model ?? "" : "")
          : undefined);
        return { id: id("stage"), workflowId: key, index, agentId: agent.id, model, role: expected,
          instruction: item.instruction?.trim() || input.instruction.trim(), input: item.input, attempt: 1,
          status: index ? "pending" : "active", createdAt: time, updatedAt: time };
      });
      const w: Workflow = { id: key, instruction: input.instruction.trim(), status: "active", stages, revision: 1,
        requestId:input.requestId, requestHash:hash,
        currentStageId: stages[0].id, metadata: input.metadata, createdAt: time, updatedAt: time };
      s.collaborationWorkflows.push(w);
      event(s,key,"workflow.created",{ stages: stages.length }); event(s,key,"stage.activated",{ stageId: w.currentStageId });
      return w;
    });
  }
  async sendMessage(key: string, input: { fromAgentId:string; toAgentId?:string; type?:CollaborationMessageType; data:unknown }) {
    return this.state.transaction(s => {
      const w = findWorkflow(s,key);
      if (w.status !== "active") throw new Error("Workflow is not active");
      if (input.type && input.type !== "message") throw new Error("Only the service creates handoffs and reviews");
      if (input.fromAgentId !== "@user" && !w.stages.some(t => t.agentId === input.fromAgentId)) throw new Error("Unknown sender Agent");
      if (input.toAgentId != null && !w.stages.some(t => t.agentId === input.toAgentId)) throw new Error("Unknown recipient Agent");
      content(input.data);
      return message(s,key,input.fromAgentId,input.toAgentId,"message",input.data);
    });
  }

  // A single commit includes the approval, stage, inbox item and audit events.
  prepare(key: string, cwd: string, approvalId?: string, task?: {form:boolean}) {
    return this.state.transaction(s => {
      const w = findWorkflow(s,key), stage = current(w);
      if (task) w.taskHandle ??= {id:id("mcp"),createdAt:now(),form:task.form};
      if (w.dispatchId) return w;
      if (approvalId && w.dispatch !== "waiting_approval") throw new Error("Approval already resolved");
      if (!authorize(s,w,cwd,approvalId)) return w;
      const next = findAgent(s,stage.agentId).protocol === "local" ? "waiting_agent" : "queued";
      if (w.dispatch !== next) {
        if (next === "queued") enqueue(s,w,stage);
        else w.dispatch = next;
        touch(w);
      }
      return w;
    });
  }
  // Select and reserve a stage under the same cross-process lock. Never run an adapter here.
  claim(key: string | undefined, cwd: string) {
    return this.state.transaction(s => {
      for (const w of queue(s)) {
        if (!authorize(s,w,cwd)) continue;
        const stage = current(w), agent = findAgent(s,stage.agentId);
        if (agent.protocol === "local") { w.dispatch = "waiting_agent"; touch(w); continue; }
        const reason = blocked(s,w,cwd);
        if (reason === "agent" && access(s,stage) === "read") continue;
        if (reason || (key && w.id !== key)) return;
        const time = now(), limits = s.scheduler ?? defaultLimits;
        w.dispatch = "running";
        w.dispatchId = id("dispatch");
        w.leaseEpoch = (w.leaseEpoch ?? 0) + 1;
        w.lease = { owner:this.owner, pid:process.pid, epoch:w.leaseEpoch, workspace:cwd, access:access(s,stage),
          startedAt:time, heartbeatAt:time, expiresAt:new Date(Date.now()+limits.leaseSeconds*1000).toISOString() };
        touch(w);
        event(s,w.id,"agent.invoking",{stageId:stage.id,agentId:agent.id,attempt:stage.attempt,model:stage.model,
          dispatchId:w.dispatchId,epoch:w.leaseEpoch,access:w.lease.access,queuedAt:w.queuedAt});
        return { workflow:w,stage,agent,dispatchId:w.dispatchId,leaseSeconds:limits.leaseSeconds };
      }
    });
  }
  renew(key:string, dispatchId:string, seconds:number) {
    return this.state.transaction(s => {
      const w = findWorkflow(s,key);
      if (!validLease(w,dispatchId) || w.lease?.owner !== this.owner) return false;
      w.lease.heartbeatAt = now();
      w.lease.expiresAt = new Date(Date.now()+seconds*1000).toISOString();
      return true;
    });
  }
  recover(cwd = process.cwd()) {
    const candidates = this.listWorkflows().filter(w => w.status === "active" && (w.dispatch === "running" || w.dispatch === "queued"));
    if (!candidates.length) return;
    this.state.transaction(s => {
      for (const w of s.collaborationWorkflows) {
        if (w.status !== "active" || (w.dispatch !== "running" && w.dispatch !== "queued")) continue;
        if (w.dispatchId) {
          if (w.lease && processExists(w.lease.pid) && Date.parse(w.lease.expiresAt) > Date.now()) continue;
          const reason = "执行中断或租约已失效，结果未知。请确认执行者已停止并核对产物。";
          verifyLater(s,w,cwd,reason);
          fail(s,w,current(w),reason);
        } else if (authorize(s,w,cwd) && (w.dispatch !== "queued" || !w.queueSeq)) {
          enqueue(s,w,current(w)); touch(w);
        }
      }
    });
  }
  cancel(key: string, taskId?:string, approvalId?:string) {
    return this.state.transaction(s => {
      const w = findWorkflow(s,key);
      if (taskId && (w.taskHandle?.id !== taskId || w.status !== "active")) throw new Error("Stale task");
      if (approvalId && (w.approvalId !== approvalId || w.dispatch !== "waiting_approval")) throw new Error("Stale approval");
      if (!["active","failed"].includes(w.status)) throw new Error("Workflow already closed");
      if (w.status === "failed") closeHandle(s,w);
      const a = s.approvals.find(a => a.id === w.approvalId);
      if (a?.status === "pending") a.status = "rejected";
      const stage = w.stages.find(t => t.id === w.currentStageId);
      if (stage) { stage.status = "cancelled"; stage.updatedAt = now(); }
      verifyLater(s,w,w.lease?.workspace ?? process.cwd(),"已请求取消，请确认原执行者不再写入工作区。");
      w.status = "cancelled"; clearDispatch(w); delete w.currentStageId;
      event(s,key,"workflow.cancelled"); touch(w); return w;
    });
  }
  retry(key: string) {
    return this.state.transaction(s => {
      const w = findWorkflow(s,key), stage = w.stages.find(t => t.id === w.currentStageId);
      if (w.status !== "failed" || stage?.status !== "failed") throw new Error("No failed stage to retry");
      if (w.verification) throw new Error("Confirm the previous writer stopped before retrying");
      closeHandle(s,w);
      stage.status = "active"; stage.updatedAt = now(); stage.attempt = (stage.attempt ?? 1)+1; delete stage.error;
      stage.retries = (stage.retries ?? 0) + 1;
      w.status = "active"; w.dispatch = "paused"; delete w.approvalId;
      event(s,key,"stage.retried",{stageId:stage.id,attempt:stage.attempt}); touch(w); return w;
    });
  }
  async failStage(key:string, stageId:string, reason:string, dispatchId?:string, uncertain = false) {
    return this.state.transaction(s => {
      const w = findWorkflow(s,key);
      if (w.dispatchId !== dispatchId) throw new Error("Stale dispatch");
      if (uncertain || (dispatchId && !validLease(w,dispatchId))) verifyLater(s,w,process.cwd(),reason);
      fail(s,w,current(w,stageId),reason); return w;
    });
  }
  async recordEvent(key:string,type:string,data?:unknown,dispatchId?:string) {
    this.state.transaction(s => {
      const w = findWorkflow(s,key);
      if (w.status === "active" && (!dispatchId || validLease(w,dispatchId))) event(s,key,type,data);
    });
  }
  async submitStage(key:string,stageId:string,result:unknown,agentId?:string,revision?:number) { return this.transition(key,stageId,"submit",result,agentId,undefined,revision); }
  async approveStage(key:string,stageId:string,review:unknown,agentId?:string,revision?:number) { return this.transition(key,stageId,"approve",review,agentId,undefined,revision); }
  async rejectStage(key:string,stageId:string,review:unknown,agentId?:string,revision?:number) { return this.transition(key,stageId,"reject",review,agentId,undefined,revision); }

  transition(key:string, stageId:string, action:"submit"|"approve"|"reject", value:unknown, agentId?:string,
    dispatchId?:string, revision?:number, requestId?:string, artifactId?:string) {
    validRequestId(requestId);
    return this.state.transaction(s => {
      const w = findWorkflow(s,key);
      const receipt = sha256({stageId,action,value,agentId,dispatchId,revision,artifactId});
      const prior = w.checkpoints?.find(item => (requestId && item.requestId === requestId) ||
        (dispatchId && item.dispatchId === dispatchId));
      if (prior) {
        if (prior.receipt !== receipt) throw new Error("Stale or conflicting stage submission");
        return w;
      }
      const t = current(w,stageId);
      if (w.dispatch === "paused") throw new Error("Workflow is paused; start it before submitting");
      if (!w.dispatch && w.stages.some(item => findAgent(s,item.agentId).protocol !== "local")) throw new Error("Workflow requires approval");
      if (revision != null && w.revision !== revision) throw new Error("Stale workflow version");
      if (!dispatchId && (t.attempt ?? 1)>1 && revision == null) throw new Error("Stale workflow: revision is required on repeat attempts");
      if (!agentId || t.agentId !== agentId) throw new Error("Not the current stage owner");
      if (w.dispatchId !== dispatchId || (!dispatchId && findAgent(s,agentId).protocol !== "local")) throw new Error("Only the assigned adapter may complete this stage");
      if (w.dispatch === "waiting_approval") throw new Error("Workflow requires approval");
      content(value);
      if (dispatchId) {
        if (!validLease(w,dispatchId) || w.lease?.owner !== this.owner) throw new Error("Stale dispatch lease");
        event(s,key,"agent.completed",{stageId,agentId,dispatchId,epoch:w.lease.epoch});
      }
      clearDispatch(w);
      const prev = w.stages[t.index-1], next = w.stages[t.index+1];
      const time = now(); t.updatedAt = time; delete t.error;
      const checkpoint = (artifact: NonNullable<Stage["artifact"]>, nextStageId?:string) => {
        const point: StageCheckpoint = {id:id("checkpoint"),stageId,action,at:time,attempt:t.attempt ?? 1,
          artifactId:artifact.id,version:artifact.version,dispatchId,requestId,receipt,nextStageId};
        (w.checkpoints ??= []).push(point);
        event(s,key,"stage.checkpoint",{checkpointId:point.id,stageId,action,artifactId:artifact.id,version:artifact.version,nextStageId});
      };
      if (action === "submit") {
        if (t.role !== "worker") throw new Error("Reviewer must approve or reject");
        t.status = "submitted"; t.result = value;
        t.artifact = {id:id("artifact"),version:(t.artifact?.version ?? 0)+1,digest:sha256(value)};
        (s.artifacts ??= {})[t.artifact.id] = value;
        event(s,key,"stage.submitted",{stageId,agentId,attempt:t.attempt,artifact:t.artifact});
        checkpoint(t.artifact,next?.id);
      } else {
        if (t.role !== "reviewer" || prev?.role !== "worker" || prev.status !== "submitted" || prev.agentId === t.agentId) throw new Error("Independent review of a submitted result is required");
        if (!prev.artifact) {
          prev.artifact = {id:id("artifact"),version:1,digest:sha256(prev.result)};
          (s.artifacts ??= {})[prev.artifact.id] = prev.result;
        }
        const artifact = prev.artifact;
        if (artifact.digest !== sha256(prev.result) || (artifactId != null && artifactId !== artifact.id)
          || (t.handoff?.artifact && t.handoff.artifact.id !== artifact.id)
          || sha256(t.handoff?.previousResult) !== artifact.digest) throw new Error("Stale review artifact");
        t.decision = {action,artifactId:artifact.id,version:artifact.version,reviewer:agentId,at:time};
        t.review = value; t.status = action === "approve" ? "approved" : "rejected";
        message(s,key,agentId,prev.agentId,"review",{stageId,decision:t.status,artifact,review:value});
        event(s,key,`stage.${t.status}`,{stageId,agentId,decision:t.decision,review:value});
        checkpoint(artifact,action === "reject" ? prev.id : next?.id);
        if (action === "reject") {
          prev.handoff = {previousStageId:t.id,previousAgentId:agentId,previousResult:prev.result,artifact,review:value};
          prev.error = typeof value === "string" ? value : "Review rejected the work";
          prev.status = "active"; prev.updatedAt = time; w.currentStageId = prev.id;
          prev.rejections = (prev.rejections ?? 0)+1;
          if (prev.rejections >= maxAttempts) {
            fail(s,w,prev,"连续退回达到上限，请核对意见后重试。"); return w;
          }
          prev.attempt = (prev.attempt ?? 1)+1;
          this.activate(s,w,prev); return w;
        }
      }
      if (!next) {
        w.status = "completed"; delete w.currentStageId; delete w.dispatch;
        event(s,key,"workflow.completed",{stageId}); touch(w); return w;
      }
      next.handoff = { previousStageId:t.id, previousAgentId:t.agentId,
        artifact:t.role === "reviewer" ? prev.artifact : t.artifact,
        previousResult: t.role === "reviewer" ? prev.result : t.result, review:t.review };
      if (next.role === "reviewer") next.attempt = Math.max(next.attempt ?? 1, t.attempt ?? 1);
      delete next.error; delete next.review; delete next.decision;
      const route = { fromStageId:t.id,toStageId:next.id,fromAgentId:agentId,toAgentId:next.agentId };
      message(s,key,agentId,next.agentId,"handoff",{...route,instruction:next.instruction,input:next.input,handoff:next.handoff});
      event(s,key,"handoff.created",route); this.activate(s,w,next); return w;
    });
  }
  private activate(s:StateFile,w:Workflow,t:Stage) {
    t.status = "active"; t.updatedAt = now(); w.currentStageId = t.id;
    event(s,w.id,"stage.activated",{stageId:t.id,agentId:t.agentId,attempt:t.attempt});
    if (findAgent(s,t.agentId).protocol === "local") w.dispatch = "waiting_agent";
    else if (w.approvalId) enqueue(s,w,t);
    else w.dispatch = "paused";
    touch(w);
  }
}
