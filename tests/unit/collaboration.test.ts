import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { CollaborationService } from "../../src/collaboration/service.js";
import { StateStore } from "../../src/state/store.js";

async function withService(run: (service: CollaborationService) => Promise<void>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "personal-agent-collaboration-"));
  try {
    const state = new StateStore(path.join(dir, "state.json"));
    await state.load();
    await run(new CollaborationService(state));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("worker review and handoff move a workflow through its stages", async () => {
  await withService(async (service) => {
    await service.registerAgent({ id: "worker-a", name: "Worker A" });
    await service.registerAgent({ id: "reviewer-b", name: "Reviewer B" });
    await service.registerAgent({ id: "worker-c", name: "Worker C" });

    let workflow = await service.createWorkflow({
      instruction: "Build and verify a feature",
      stages: [
        { agentId: "worker-a", role: "worker" },
        { agentId: "reviewer-b", role: "reviewer" },
        { agentId: "worker-c", role: "worker", instruction: "Apply the approved handoff" },
      ],
    });

    const workerStage = workflow.stages[0];
    const reviewStage = workflow.stages[1];
    const finalStage = workflow.stages[2];
    assert.equal(workflow.currentStageId, workerStage.id);

    workflow = await service.submitStage(
      workflow.id,
      workerStage.id,
      { files: ["feature.ts"] },
      "worker-a",
    );
    assert.equal(workflow.currentStageId, reviewStage.id);
    assert.equal(workflow.stages[0].status, "submitted");
    assert.equal(workflow.stages[1].status, "active");

    workflow = await service.approveStage(
      workflow.id,
      reviewStage.id,
      { passed: true },
      "reviewer-b",
    );
    assert.equal(workflow.currentStageId, finalStage.id);
    assert.equal(workflow.stages[1].status, "approved");
    assert.equal(workflow.stages[2].status, "active");

    workflow = await service.submitStage(workflow.id, finalStage.id, { done: true }, "worker-c");
    assert.equal(workflow.status, "completed");
    assert.equal(workflow.currentStageId, undefined);
    assert.equal(workflow.stages[2].status, "submitted");
    assert.equal(service.getEvents(workflow.id).some((event) => event.type === "handoff.created"), true);
  });
});

test("review rejection returns control to the previous worker", async () => {
  await withService(async (service) => {
    await service.registerAgent({ id: "worker-a", name: "Worker A" });
    await service.registerAgent({ id: "reviewer-b", name: "Reviewer B" });
    const workflow = await service.createWorkflow({
      instruction: "Review this task",
      stages: [
        { agentId: "worker-a", role: "worker" },
        { agentId: "reviewer-b", role: "reviewer" },
      ],
    });
    const workerStage = workflow.stages[0];
    const reviewStage = workflow.stages[1];
    await service.submitStage(workflow.id, workerStage.id, { version: 1 }, "worker-a");

    const rejected = await service.rejectStage(
      workflow.id,
      reviewStage.id,
      "Please add tests",
      "reviewer-b",
    );
    assert.equal(rejected.currentStageId, workerStage.id);
    assert.equal(rejected.stages[0].status, "active");
    assert.equal(rejected.stages[0].error, "Please add tests");
    assert.equal(rejected.stages[1].status, "rejected");
    assert.equal(service.getMessages(workflow.id).at(-1)?.type, "review");
  });
});

test("automated dispatches sharing the workspace are claimed one at a time", async () => {
  await withService(async (service) => {
    await service.registerAgent({ id: "worker-a", name: "Worker A", protocol: "process", endpoint: "node" });
    await service.registerAgent({ id: "worker-b", name: "Worker B", protocol: "process", endpoint: "node" });
    const first = await service.createWorkflow({
      instruction: "First task",
      stages: [{ agentId: "worker-a", role: "worker" }],
    });
    const second = await service.createWorkflow({
      instruction: "Second task",
      stages: [{ agentId: "worker-b", role: "worker" }],
    });
    const prepareRemote = (workflowId: string) => service.prepare(workflowId, process.cwd());
    const authorize = (workflowId: string) => {
      const pending = prepareRemote(workflowId);
      const approvalId = pending.approvalId!;
      return service.prepare(workflowId, process.cwd(), approvalId);
    };
    authorize(first.id);
    const firstDispatch = service.claim(first.id, process.cwd());
    assert.ok(firstDispatch);
    authorize(second.id);
    assert.equal(service.claim(second.id, process.cwd()), undefined);

    service.transition(
      first.id,
      first.stages[0].id,
      "submit",
      { done: true },
      "worker-a",
      firstDispatch.dispatchId,
    );
    assert.ok(service.claim(second.id, process.cwd()));
  });
});

test("an expired queued approval returns to the approval gate", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "personal-agent-collaboration-approval-"));
  try {
    const state = new StateStore(path.join(dir, "state.json"));
    await state.load();
    const service = new CollaborationService(state);
    await service.registerAgent({ id: "worker", name: "Worker", protocol: "process", endpoint: "node" });
    const workflow = await service.createWorkflow({
      instruction: "Run after approval",
      stages: [{ agentId: "worker" }],
    });
    const initial = service.prepare(workflow.id, dir);
    const oldApprovalId = initial.approvalId!;
    state.transaction(s => {
      s.approvals.find(item => item.id === oldApprovalId)!.expiresAt = new Date(Date.now() - 1000).toISOString();
    });

    const recovered = service.prepare(workflow.id, dir);
    assert.equal(recovered.dispatch, "waiting_approval");
    assert.notEqual(recovered.approvalId, oldApprovalId);
    assert.equal(state.getApproval(oldApprovalId)?.status, "expired");
    assert.equal(state.getApproval(recovered.approvalId!)?.status, "pending");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
