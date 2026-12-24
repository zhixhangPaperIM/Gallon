import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { Orchestrator } from "../../src/core/orchestrator.js";
import { serve } from "../../src/server/http-server.js";
import { StateStore } from "../../src/state/store.js";
import { ProcessAgentAdapter } from "../../src/agents/adapters.js";
import type { AgentInvocation, PersonalAgentConfig } from "../../src/types.js";

test("shared-workspace workflows run in order and the queue advances automatically", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gallon-collab-scheduler-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config: PersonalAgentConfig = {
    homeDir: dir,
    workspace: dir,
    host: "127.0.0.1",
    port: 0,
    modelTimeoutMs: 5_000,
    pluginPaths: [],
    skillRoot: path.join(dir, "skills"),
    skillAllowlist: [],
  };
  const state = new StateStore(path.join(dir, "state.json"));
  const orchestrator = new Orchestrator(config, state);
  await orchestrator.initialize();
  await orchestrator.collaboration.registerAgent({
    id: "worker-a", name: "Worker A", protocol: "process", endpoint: "node",
  });
  await orchestrator.collaboration.registerAgent({
    id: "worker-b", name: "Worker B", protocol: "process", endpoint: "node",
  });
  const first = await orchestrator.collaboration.createWorkflow({
    instruction: "first", stages: [{ agentId: "worker-a" }],
  });
  const second = await orchestrator.collaboration.createWorkflow({
    instruction: "second", stages: [{ agentId: "worker-b" }],
  });

  let releaseFirst!: () => void;
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
  const invoked: string[] = [];
  t.mock.method(ProcessAgentAdapter.prototype, "invoke", async (job: AgentInvocation) => {
    invoked.push(job.instruction);
    if (job.instruction === "first") await firstGate;
    return { status: "completed", result: { done: true } };
  });

  const firstApproval = await orchestrator.startCollaboration(first.id);
  orchestrator.collaboration.prepare(first.id, dir, firstApproval.approvalId);
  const secondApproval = await orchestrator.startCollaboration(second.id);
  assert.equal(secondApproval.dispatch, "waiting_approval");
  orchestrator.collaboration.prepare(second.id, dir, secondApproval.approvalId);
  const server = await serve(config, orchestrator);
  t.after(() => new Promise<void>((resolve, reject) =>
    server.close(error => error ? reject(error) : resolve())));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(invoked, ["first"]);

  state.transaction(s => {
    s.approvals.find(item => item.id === secondApproval.approvalId)!.expiresAt =
      new Date(Date.now() - 1000).toISOString();
  });
  releaseFirst();
  for (let attempt = 0; attempt < 100; attempt++) {
    if (orchestrator.collaboration.getWorkflow(second.id)?.dispatch === "waiting_approval") break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const renewed = orchestrator.collaboration.getWorkflow(second.id)!;
  assert.equal(renewed.status, "active");
  assert.equal(renewed.dispatch, "waiting_approval");
  assert.notEqual(renewed.approvalId, secondApproval.approvalId);
  assert.equal(state.getApproval(secondApproval.approvalId!)?.status, "expired");

  await orchestrator.startCollaboration(second.id, renewed.approvalId);
  for (let attempt = 0; attempt < 100; attempt++) {
    if (orchestrator.collaboration.getWorkflow(second.id)?.status === "completed") break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.deepEqual(invoked, ["first", "second"]);
  assert.equal(orchestrator.collaboration.getWorkflow(first.id)?.status, "completed");
  assert.equal(orchestrator.collaboration.getWorkflow(second.id)?.status, "completed");
});
