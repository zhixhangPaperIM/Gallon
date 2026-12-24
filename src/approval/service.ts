import type { ApprovalRequest, RiskLevel } from "../types.js";
import { StateStore } from "../state/store.js";
import { id, sha256 } from "../util.js";

export class ApprovalService {
  constructor(
    private readonly state: StateStore,
    private readonly ttlMs = 10 * 60 * 1000,
  ) {}

  async request(
    taskId: string,
    pluginId: string,
    action: string,
    preview: Record<string, unknown>,
    risk: RiskLevel = "medium",
    binding: unknown = preview,
  ): Promise<ApprovalRequest> {
    const now = new Date();
    const approval: ApprovalRequest = {
      id: id("approval"),
      taskId,
      pluginId,
      action,
      risk,
      preview,
      parameterHash: sha256({ taskId, pluginId, action, binding }),
      status: "pending",
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + this.ttlMs).toISOString(),
    };
    await this.state.saveApproval(approval);
    return approval;
  }

  async approve(id: string): Promise<ApprovalRequest> {
    const approval = this.state.getApproval(id);
    if (!approval) throw new Error(`Unknown approval: ${id}`);
    if (new Date(approval.expiresAt).getTime() < Date.now()) {
      approval.status = "expired";
    } else if (approval.status === "pending") {
      approval.status = "approved";
    }
    await this.state.saveApproval(approval);
    return approval;
  }

  async reject(id: string): Promise<ApprovalRequest> {
    const approval = this.state.getApproval(id);
    if (!approval) throw new Error(`Unknown approval: ${id}`);
    if (approval.status === "pending") approval.status = "rejected";
    await this.state.saveApproval(approval);
    return approval;
  }

  getForTask(taskId: string): ApprovalRequest | undefined {
    return this.state.getApprovalForTask(taskId);
  }

  get(id: string): ApprovalRequest | undefined {
    return this.state.getApproval(id);
  }
}
