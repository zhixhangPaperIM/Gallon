import type { CollaborationAgent as Agent, CollaborationWorkflow as Workflow, CollaborationStage as Stage,
  CollaborationMessage, CollaborationMessageType, CollaborationStageRole, ApprovalRequest } from "../types.js";
import { StateStore, type StateFile } from "../state/store.js";
import { id, sha256, redact } from "../util.js";

export type RegisterCollaborationAgentInput = Pick<Agent, "id" | "name" | "protocol" | "endpoint" | "metadata" | "capabilities">;
export interface CreateCollaborationWorkflowInput {
  instruction: string;
  stages: Array<{ agentId: string; role?: CollaborationStageRole; instruction?: string; input?: unknown }>;
  metadata?: Record<string, unknown>;
}
export const maxAttempts = 3;
const now = () => new Date().toISOString();
function event(s: StateFile, workflowId: string, type: string, data?: unknown) {
  s.collaborationEvents.push({ id: id("event"), workflowId, type, data:redact(data), createdAt: now() });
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
  w.status = "failed"; delete w.dispatch; delete w.dispatchId;
  stage.status = "failed"; stage.error = reason; stage.updatedAt = now();
  event(s, w.id, "stage.failed", { stageId: stage.id, agentId: stage.agentId, error: reason });
  touch(w);
}
function plan(s: StateFile, w: Workflow, cwd: string) {
  return { workflowId: w.id, instruction: w.instruction, cwd, maxAttempts,
    stages: w.stages.map(t => {
      const a = findAgent(s, t.agentId);
      return { stageId: t.id, agentId: a.id, name: a.name, protocol: a.protocol,
        endpoint: a.endpoint ?? (a.protocol === "codex" ? "Configured local Codex CLI" : undefined),
        args: a.metadata?.args,
        sandbox: a.protocol === "codex" ? (t.role === "reviewer" || a.metadata?.sandbox !== "workspace-write"
          ? "read-only" : "workspace-write") : undefined,
        capabilities: a.capabilities,
        role: t.role, instruction: t.instruction, input: t.input };
    }) };
}
function activeGrant(s: StateFile, w: Workflow, cwd: string) {
  const a = s.approvals.find(a => a.id === w.approvalId);
  if (!a || a.taskId !== w.id || a.pluginId !== "builtin.collaboration" || a.action !== "collaboration.workflow.run"
    || a.parameterHash !== sha256(plan(s,w,cwd)) || a.status !== "approved") throw new Error("Workflow requires approval");
}

export class CollaborationService {
  constructor(private readonly state: StateStore) {}
  listAgents() { return this.state.getCollaborationAgents().map(a => {
    if (a.status === "online" && (!a.lastSeenAt || Date.now() - Date.parse(a.lastSeenAt) > 120_000)) a.status = "unknown";
    return a;
  }); }
  listWorkflows() { return this.state.getCollaborationWorkflows(); }
  getWorkflow(key: string) { return this.state.getCollaborationWorkflow(key); }
  getMessages(key: string) { return this.state.getCollaborationMessages(key); }
  getEvents(key: string) { return this.state.getCollaborationEvents(key); }
  getInbox(key: string) {
    if (!this.listAgents().some(a => a.id === key)) throw new Error("Unknown collaboration Agent");
    return this.listWorkflows().filter(w => w.status === "active").flatMap(workflow => {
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
    const agent: Agent = { id: key, name, protocol,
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
    return this.state.transaction(s => {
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
        return { id: id("stage"), workflowId: key, index, agentId: agent.id, role: expected,
          instruction: item.instruction?.trim() || input.instruction.trim(), input: item.input, attempt: 1,
          status: index ? "pending" : "active", createdAt: time, updatedAt: time };
      });
      const w: Workflow = { id: key, instruction: input.instruction.trim(), status: "active", stages, revision: 1,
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
  prepare(key: string, cwd: string, approvalId?: string) {
    return this.state.transaction(s => {
      const w = findWorkflow(s,key), stage = current(w);
      if (w.dispatchId) return w;
      if (approvalId && w.dispatch !== "waiting_approval") throw new Error("Approval already resolved");
      const preview = plan(s,w,cwd);
      if (preview.stages.some(t => t.protocol !== "local")) {
        let approval = s.approvals.find(a => a.id === w.approvalId);
        if (approval?.status === "pending" && Date.parse(approval.expiresAt) <= Date.now()) approval.status = "expired";
        if (approvalId) {
          if (!approval || approval.id !== approvalId || approval.taskId !== key || approval.status !== "pending"
            || approval.parameterHash !== sha256(preview)) throw new Error("Approval is expired or changed; request a new preview");
          approval.status = "approved"; event(s,key,"approval.approved",{approvalId});
        }
        if (approval?.status !== "approved") {
          if (approval?.status !== "pending") {
            const a: ApprovalRequest = { id: id("approval"), taskId:key, pluginId:"builtin.collaboration", action:"collaboration.workflow.run",
              risk: "high", status:"pending", preview:redact(preview), parameterHash:sha256(preview), createdAt:now(), expiresAt:new Date(Date.now()+600000).toISOString() };
            s.approvals.push(a); w.approvalId = a.id; event(s,key,"approval.required",{approvalId:a.id});
          }
          w.dispatch = "waiting_approval"; touch(w); return w;
        }
        activeGrant(s,w,cwd);
      }
      w.dispatch = findAgent(s,stage.agentId).protocol === "local" ? "waiting_agent" : "running";
      touch(w); return w;
    });
  }
  claim(key: string, cwd: string) {
    return this.state.transaction(s => {
      const w = findWorkflow(s,key);
      if (w.status !== "active" || w.dispatchId || w.dispatch !== "running") return;
      const stage = current(w), agent = findAgent(s,stage.agentId);
      if (agent.protocol === "local") { w.dispatch = "waiting_agent"; touch(w); return; }
      activeGrant(s,w,cwd);
      w.dispatchId = id("dispatch"); touch(w);
      event(s,key,"agent.invoking",{stageId:stage.id,agentId:agent.id,attempt:stage.attempt});
      return { workflow:w, stage, agent, dispatchId:w.dispatchId };
    });
  }
  recover() {
    if (!this.listWorkflows().some(w => w.status === "active" && w.dispatch === "running")) return;
    this.state.transaction(s => {
      for (const w of s.collaborationWorkflows) if (w.status === "active" && w.dispatch === "running") {
        if (w.dispatchId) fail(s,w,current(w),"服务中断，执行结果未知。请核对产物后重试。");
        else { w.dispatch = "paused"; touch(w); event(s,w.id,"workflow.paused"); }
      }
    });
  }
  cancel(key: string) {
    return this.state.transaction(s => {
      const w = findWorkflow(s,key);
      if (!["active","failed"].includes(w.status)) throw new Error("Workflow already closed");
      const a = s.approvals.find(a => a.id === w.approvalId);
      if (a?.status === "pending") a.status = "rejected";
      const stage = w.stages.find(t => t.id === w.currentStageId);
      if (stage) { stage.status = "cancelled"; stage.updatedAt = now(); }
      w.status = "cancelled"; delete w.dispatch; delete w.dispatchId; delete w.currentStageId;
      event(s,key,"workflow.cancelled"); touch(w); return w;
    });
  }
  retry(key: string) {
    return this.state.transaction(s => {
      const w = findWorkflow(s,key), stage = w.stages.find(t => t.id === w.currentStageId);
      if (w.status !== "failed" || stage?.status !== "failed") throw new Error("No failed stage to retry");
      stage.status = "active"; stage.updatedAt = now(); stage.attempt = (stage.attempt ?? 1)+1; delete stage.error;
      w.status = "active"; w.dispatch = "paused"; delete w.approvalId;
      event(s,key,"stage.retried",{stageId:stage.id,attempt:stage.attempt}); touch(w); return w;
    });
  }
  async failStage(key:string, stageId:string, reason:string, dispatchId?:string) {
    return this.state.transaction(s => {
      const w = findWorkflow(s,key);
      if (w.dispatchId !== dispatchId) throw new Error("Stale dispatch");
      fail(s,w,current(w,stageId),reason); return w;
    });
  }
  async recordEvent(key:string,type:string,data?:unknown) {
    this.state.transaction(s => { if (findWorkflow(s,key).status === "active") event(s,key,type,data); });
  }
  async submitStage(key:string,stageId:string,result:unknown,agentId?:string) { return this.transition(key,stageId,"submit",result,agentId); }
  async approveStage(key:string,stageId:string,review:unknown,agentId?:string) { return this.transition(key,stageId,"approve",review,agentId); }
  async rejectStage(key:string,stageId:string,review:unknown,agentId?:string) { return this.transition(key,stageId,"reject",review,agentId); }

  transition(key:string, stageId:string, action:"submit"|"approve"|"reject", value:unknown, agentId?:string, dispatchId?:string, revision?:number) {
    return this.state.transaction(s => {
      const w = findWorkflow(s,key), t = current(w,stageId);
      if (revision != null && w.revision !== revision) throw new Error("Stale workflow version");
      if (!agentId || t.agentId !== agentId) throw new Error("Not the current stage owner");
      if (w.dispatchId !== dispatchId || (!dispatchId && findAgent(s,agentId).protocol !== "local")) throw new Error("Only the assigned adapter may complete this stage");
      if (w.dispatch === "waiting_approval") throw new Error("Workflow requires approval");
      content(value);
      if (dispatchId) event(s,key,"agent.completed",{stageId,agentId});
      delete w.dispatchId;
      const prev = w.stages[t.index-1], next = w.stages[t.index+1];
      const time = now(); t.updatedAt = time; delete t.error;
      if (action === "submit") {
        if (t.role !== "worker") throw new Error("Reviewer must approve or reject");
        t.status = "submitted"; t.result = value;
        event(s,key,"stage.submitted",{stageId,agentId,attempt:t.attempt,result:value});
      } else {
        if (t.role !== "reviewer" || prev?.role !== "worker" || prev.status !== "submitted" || prev.agentId === t.agentId) throw new Error("Independent review of a submitted result is required");
        t.review = value; t.status = action === "approve" ? "approved" : "rejected";
        message(s,key,agentId,prev.agentId,"review",{stageId,decision:t.status,review:value});
        event(s,key,`stage.${t.status}`,{stageId,agentId,review:value});
        if (action === "reject") {
          prev.handoff = {previousStageId:t.id,previousAgentId:agentId,previousResult:prev.result,review:value};
          prev.error = typeof value === "string" ? value : "Review rejected the work";
          prev.status = "active"; prev.updatedAt = time; w.currentStageId = prev.id;
          if ((prev.attempt ?? 1) >= maxAttempts) {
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
        previousResult: t.role === "reviewer" ? prev.result : t.result, review:t.review };
      if (next.role === "reviewer") next.attempt = t.attempt;
      delete next.error; delete next.review;
      const route = { fromStageId:t.id,toStageId:next.id,fromAgentId:agentId,toAgentId:next.agentId };
      message(s,key,agentId,next.agentId,"handoff",{...route,instruction:next.instruction,input:next.input,handoff:next.handoff});
      event(s,key,"handoff.created",route); this.activate(s,w,next); return w;
    });
  }
  private activate(s:StateFile,w:Workflow,t:Stage) {
    t.status = "active"; t.updatedAt = now(); w.currentStageId = t.id;
    w.dispatch = findAgent(s,t.agentId).protocol === "local" ? "waiting_agent" : w.approvalId ? "running" : "paused";
    event(s,w.id,"stage.activated",{stageId:t.id,agentId:t.agentId,attempt:t.attempt}); touch(w);
  }
}
