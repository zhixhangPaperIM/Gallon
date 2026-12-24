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
