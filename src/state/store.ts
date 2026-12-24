import path from "node:path";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type {
  ApprovalRequest,
  CollaborationAgent,
  CollaborationEvent,
  CollaborationMessage,
  CollaborationWorkflow,
  ConversationModelSelection,
  TaskEvent,
  TaskRecord,
} from "../types.js";

export interface StateFile {
  enabledPlugins: string[];
  tasks: TaskRecord[];
  approvals: ApprovalRequest[];
  events: TaskEvent[];
  collaborationAgents: CollaborationAgent[];
  collaborationWorkflows: CollaborationWorkflow[];
  collaborationMessages: CollaborationMessage[];
  collaborationEvents: CollaborationEvent[];
  conversationModel?: ConversationModelSelection;
}

const emptyState = (): StateFile => ({
  enabledPlugins: [],
  tasks: [],
  approvals: [],
  events: [],
  collaborationAgents: [],
  collaborationWorkflows: [],
  collaborationMessages: [],
  collaborationEvents: [],
});

// Each transaction sees the last committed file, including writes from a CLI process.
// Keep the critical section synchronous: no network calls or awaited work under lock.
export class StateStore {
  constructor(private readonly filePath: string) {}

  async load(): Promise<void> {
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    try { this.read(); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.transaction(() => undefined);
    }
  }

  private read(): StateFile {
    const raw = JSON.parse(readFileSync(this.filePath, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid local state");
    return { ...emptyState(), ...raw };
  }

  transaction<T>(mutate: (draft: StateFile) => T): T {
    const lock = this.filePath + ".lock";
    const tmp = this.filePath + "." + randomUUID() + ".tmp";
    // Windows also supports exclusive creation. Never replace another writer's snapshot.
    const fd = openSync(lock, "wx", 0o600);
    try {
      writeFileSync(fd, String(process.pid));
      let draft: StateFile;
      try { draft = this.read(); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        draft = emptyState();
      }
      const result = mutate(draft);
      if (result instanceof Promise) throw new Error("Only synchronous transactions are supported");
      writeFileSync(tmp, JSON.stringify(draft), { mode: 0o600, flag: "wx", flush: true });
      renameSync(tmp, this.filePath);
      return structuredClone(result);
    } finally {
      closeSync(fd);
      unlinkSync(lock);
      try { unlinkSync(tmp); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }

  async persist() { this.transaction(() => undefined); }
  getEnabledPlugins() { return this.read().enabledPlugins; }
  async setEnabledPlugins(ids: string[]) { this.transaction(s => { s.enabledPlugins = [...new Set(ids)]; }); }
  getTasks() { return this.read().tasks; }
  getTask(id: string) { return this.getTasks().find(t => t.id === id); }
  async saveTask(task: TaskRecord) {
    this.transaction(s => {
      const i = s.tasks.findIndex(t => t.id === task.id);
      if (i < 0) s.tasks.push(task);
      else {
        if (["cancelled", "completed", "failed"].includes(s.tasks[i].status)) throw new Error("Task is already terminal");
        s.tasks[i] = task;
      }
    });
  }
  getApprovals() { return this.read().approvals; }
  getApproval(id: string) { return this.getApprovals().find(a => a.id === id); }
  getApprovalForTask(taskId: string) { return this.getApprovals().find(a => a.taskId === taskId && a.status === "pending"); }
  async saveApproval(approval: ApprovalRequest) {
    this.transaction(s => {
      const i = s.approvals.findIndex(a => a.id === approval.id);
      if (i < 0) s.approvals.push(approval);
      else {
        if (s.approvals[i].status !== "pending") throw new Error("Approval already resolved");
        s.approvals[i] = approval;
      }
    });
  }
  getEvents(taskId: string) { return this.read().events.filter(e => e.taskId === taskId); }
  async appendEvent(event: TaskEvent) { this.transaction(s => { s.events.push(event); }); }
  getCollaborationAgents() { return this.read().collaborationAgents; }
  getCollaborationWorkflows() { return this.read().collaborationWorkflows; }
  getCollaborationWorkflow(id: string) { return this.getCollaborationWorkflows().find(w => w.id === id); }
  getCollaborationMessages(workflowId: string) { return this.read().collaborationMessages.filter(m => m.workflowId === workflowId); }
  getCollaborationEvents(workflowId: string) { return this.read().collaborationEvents.filter(e => e.workflowId === workflowId); }
  getConversationModel() { return this.read().conversationModel; }
  async setConversationModel(selection: ConversationModelSelection) {
    this.transaction(s => { s.conversationModel = selection; });
  }
}
