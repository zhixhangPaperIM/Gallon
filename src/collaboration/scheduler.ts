import type { CollaborationWorkflow as Workflow, CollaborationStage as Stage, SchedulerLimits } from "../types.js";
import type { StateFile } from "../state/store.js";
import { id, redact } from "../util.js";
import path from "node:path";

export const defaultLimits: SchedulerLimits = { global: 2, workspace: 2, perAgent: 1, leaseSeconds: 60 };

export function parseLimits(input: Record<string, unknown>, previous = defaultLimits): SchedulerLimits {
  const limits = { ...previous };
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(defaultLimits, key)) throw new Error(`Invalid scheduler setting: ${key}`);
    const [min, max] = key === "leaseSeconds" ? [10, 3600] : [1, 32];
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
      throw new Error(`${key} must be an integer from ${min} to ${max}`);
    }
    limits[key as keyof SchedulerLimits] = value;
  }
  return limits;
}

export function event(s: StateFile, workflowId: string, type: string, data?: unknown) {
  const seq = (s.collaborationEvents.at(-1)?.seq ?? 0) + 1;
  s.collaborationEvents.push({ seq, id: id("event"), workflowId, type, data: redact(data), createdAt: new Date().toISOString() });
  return seq;
}

export function enqueue(s: StateFile, w: Workflow, stage: Stage) {
  if (w.dispatch === "queued" && w.queueSeq != null) return;
  w.dispatch = "queued";
  w.queuedAt = new Date().toISOString();
  w.queueSeq = event(s, w.id, "workflow.queued", {stageId: stage.id, agentId: stage.agentId});
}

export function queue(s: StateFile) {
  return s.collaborationWorkflows.filter(w => w.status === "active" && w.dispatch === "queued" && !w.dispatchId)
    .sort((a,b) => (a.queueSeq ?? 0) - (b.queueSeq ?? 0) || a.createdAt.localeCompare(b.createdAt));
}

export function access(s: StateFile, stage: Stage) {
  const a = s.collaborationAgents.find(item => item.id === stage.agentId);
  // Neither HTTP nor arbitrary child processes enforce a read-only sandbox.
  return a?.protocol === "codex" && (stage.role === "reviewer" || a.metadata?.sandbox !== "workspace-write")
    ? "read" : "write";
}

export function stageOf(w: Workflow) { return w.stages.find(t => t.id === w.currentStageId)!; }

function sameWorkspace(a: string, b: string) {
  return path.relative(a,b) === "";
}

export function blocked(s: StateFile, w: Workflow, cwd: string) {
  const limits = s.scheduler ?? defaultLimits;
  const running = s.collaborationWorkflows.filter(item => item.dispatchId);
  if (s.collaborationWorkflows.some(item => item.verification && sameWorkspace(item.verification.workspace,cwd))) return "verification";
  if (running.length >= limits.global) return "global";
  const here = running.filter(item => !item.lease || sameWorkspace(item.lease.workspace,cwd));
  if (here.length >= limits.workspace) return "workspace";
  const stage = stageOf(w);
  if (here.length && (access(s, stage) === "write" || here.some(item => item.lease?.access !== "read"))) return "exclusive";
  if (running.filter(item => stageOf(item)?.agentId === stage.agentId).length >= limits.perAgent) return "agent";
  return undefined;
}

export function schedulerSnapshot(s: StateFile, cwd: string) {
  const describe = (w: Workflow) => ({ workflowId: w.id, stageId: w.currentStageId,
    agentId: stageOf(w)?.agentId, queuedAt: w.queuedAt, lease: w.lease, verification: w.verification });
  const waiting = queue(s);
  return {
    limits: s.scheduler ?? defaultLimits,
    running: s.collaborationWorkflows.filter(w => w.dispatchId).map(describe),
    queued: waiting.map((w, i) => ({...describe(w), position: i + 1, reason: blocked(s,w,cwd) ?? "queued"})),
    verification: s.collaborationWorkflows.filter(w => w.verification).map(describe),
  };
}
