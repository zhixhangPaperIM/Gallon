export type PluginKind = "tool" | "skill" | "agent" | "connector";
export type ApprovalMode = "none" | "required";
export type RiskLevel = "low" | "medium" | "high";

export interface PluginDescriptor {
  id: string;
  version: string;
  kind: PluginKind;
  displayName: string;
  description?: string;
  entry: string;
  capabilities: string[];
  approval: Record<string, ApprovalMode>;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  source?: string;
  enabled?: boolean;
  metadata?: Record<string, unknown>;
}

export interface InvocationContext {
  taskId: string;
  cwd: string;
  approvalId?: string;
  signal?: AbortSignal;
  emit?: (event: string, data?: unknown) => Promise<void>;
}

export interface PluginResult {
  ok: boolean;
  data?: unknown;
  error?: string;
  approval?: ApprovalRequest;
}

export interface ApprovalRequest {
  id: string;
  taskId: string;
  pluginId: string;
  action: string;
  risk: RiskLevel;
  preview: Record<string, unknown>;
  parameterHash: string;
  status: "pending" | "approved" | "rejected" | "expired";
  createdAt: string;
  expiresAt: string;
}

export type TaskStatus =
  | "pending"
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "cancelled";

export type CollaborationWorkflowStatus =
  | "active"
  | "completed"
  | "failed"
  | "cancelled";

export type CollaborationStageStatus =
  | "pending"
  | "active"
  | "submitted"
  | "approved"
  | "rejected"
  | "cancelled"
  | "failed";

export type CollaborationStageRole = "worker" | "reviewer" | "custom";

export interface CollaborationAgent {
  id: string;
  name: string;
  endpoint?: string;
  protocol?: "http" | "process" | "local" | "codex";
  capabilities?: string[];
  status: "online" | "offline" | "unknown";
  lastSeenAt?: string;
  metadata?: Record<string, unknown>;
}

export interface CollaborationStage {
  id: string;
  workflowId: string;
  index: number;
  agentId: string;
  role: CollaborationStageRole;
  instruction: string;
  status: CollaborationStageStatus;
  input?: unknown;
  result?: unknown;
  review?: unknown;
  attempt?: number;
  handoff?: {
    previousStageId: string;
    previousAgentId: string;
    previousResult?: unknown;
    review?: unknown;
  };
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CollaborationWorkflow {
  id: string;
  instruction: string;
  status: CollaborationWorkflowStatus;
  currentStageId?: string;
  revision?: number;
  dispatch?: "waiting_approval" | "running" | "waiting_agent" | "paused";
  approvalId?: string;
  dispatchId?: string;
  stages: CollaborationStage[];
  createdAt: string;
  updatedAt: string;
  metadata?: Record<string, unknown>;
}

export type CollaborationMessageType = "message" | "handoff" | "review";

export interface CollaborationMessage {
  id: string;
  workflowId: string;
  fromAgentId: string;
  toAgentId?: string;
  type: CollaborationMessageType;
  data: unknown;
  createdAt: string;
}

export interface CollaborationEvent {
  id: string;
  workflowId: string;
  type: string;
  data?: unknown;
  createdAt: string;
}

export interface TaskRecord {
  id: string;
  instruction: string;
  pluginId?: string;
  action?: string;
  input?: unknown;
  skillIds?: string[];
  status: TaskStatus;
  result?: unknown;
  error?: string;
  createdAt: string;
  updatedAt: string;
  approvalId?: string;
}

export interface TaskEvent {
  id: string;
  taskId: string;
  type: string;
  data?: unknown;
  createdAt: string;
}

export interface AgentInvocation {
  taskId: string;
  instruction: string;
  context?: Record<string, unknown>;
  capabilities?: string[];
  tools?: unknown[];
  timeoutMs?: number;
}

export interface AgentResult {
  status: "completed" | "failed" | "cancelled";
  result?: unknown;
  error?: string;
  events?: Array<Record<string, unknown>>;
  toolCalls?: unknown[];
}

export interface AgentAdapter {
  id: string;
  kind: "http" | "process";
  invoke(invocation: AgentInvocation, signal?: AbortSignal): Promise<AgentResult>;
}

export interface PersonalAgentConfig {
  homeDir: string;
  workspace: string;
  host: string;
  port: number;
  modelBaseUrl?: string;
  modelName?: string;
  modelApiKey?: string;
  magpieBaseUrl?: string;
  magpieApiKey?: string;
  modelTimeoutMs: number;
  pluginPaths: string[];
  skillRoot: string;
  skillAllowlist: string[];
}

export interface ConversationModelSelection {
  provider: "codex-cli" | "openai-compatible" | "magpie";
  model?: string;
}
