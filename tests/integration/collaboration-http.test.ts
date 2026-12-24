import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { createHttpServer } from "../../src/server/http-server.js";
import { Orchestrator } from "../../src/core/orchestrator.js";
import { StateStore } from "../../src/state/store.js";
import { CollaborationService } from "../../src/collaboration/service.js";
import { ProcessAgentAdapter } from "../../src/agents/adapters.js";
import type { AgentInvocation } from "../../src/types.js";
import type { PersonalAgentConfig } from "../../src/types.js";

async function jsonRequest(
  baseUrl: string,
  route: string,
  init?: RequestInit,
): Promise<any> {
  const response = await fetch(`${baseUrl}${route}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const body = await response.json();
  assert.equal(response.ok, true, JSON.stringify(body));
  return body;
}

test("HTTP collaboration API completes worker-reviewer handoff", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "personal-agent-http-collab-"));
  const config: PersonalAgentConfig = {
    homeDir: dir,
    workspace: dir,
    host: "127.0.0.1",
    port: 0,
    modelTimeoutMs: 1000,
    pluginPaths: [],
    skillRoot: path.join(dir, "skills"),
    skillAllowlist: [],
  };
  const state = new StateStore(path.join(dir, "state.json"));
  const orchestrator = new Orchestrator(config, state);
  await orchestrator.initialize();
  const server = createHttpServer(config, orchestrator);
  await new Promise<void>((resolve) => server.listen(0, config.host, () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://${config.host}:${address.port}`;

  try {
    const model = await jsonRequest(baseUrl, "/conversation-model", {
      method: "POST",
      body: JSON.stringify({ provider: "codex-cli" }),
    });
    assert.deepEqual(model.selected, { provider: "codex-cli" });
    const options = await jsonRequest(baseUrl, "/conversation-model");
    assert.equal(options.selected.provider, "codex-cli");
    assert.equal(options.options.some((item: { provider: string }) => item.provider === "codex-cli"), true);
    assert.equal(
      options.options.some((item: { provider: string }) => item.provider === "magpie"),
      options.available.magpie,
    );
    const doctor = await jsonRequest(baseUrl, "/doctor");
    assert.equal(doctor.model.provider, "codex-cli");

    const codexWorker = await jsonRequest(baseUrl, "/collaboration/agents/register", {
      method: "POST",
      body: JSON.stringify({ id: "codex-worker", name: "Codex Worker", protocol: "codex", metadata: { sandbox: "read-only" } }),
    });
    const codexReviewer = await jsonRequest(baseUrl, "/collaboration/agents/register", {
      method: "POST",
      body: JSON.stringify({ id: "codex-reviewer", name: "Codex Reviewer", protocol: "codex", metadata: { sandbox: "workspace-write" } }),
    });
    assert.equal(codexWorker.protocol, "codex");
    assert.equal(codexReviewer.metadata.sandbox, "workspace-write");
    const gatedWorkflow = await jsonRequest(baseUrl, "/collaboration/workflows", {
      method: "POST",
      body: JSON.stringify({
        instruction: "Codex++ approval gate",
        stages: [
          { agentId: "codex-worker", role: "worker" },
          { agentId: "codex-reviewer", role: "reviewer" },
        ],
      }),
    });
    const gated = await jsonRequest(baseUrl, `/collaboration/workflows/${gatedWorkflow.id}/start`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    assert.equal(gated.dispatch, "waiting_approval");
    const approval = await jsonRequest(baseUrl, `/approvals/${gated.approvalId}`);
    assert.equal(approval.preview.stages[0].sandbox, "read-only");
    assert.equal(approval.preview.stages[1].sandbox, "read-only");

    await jsonRequest(baseUrl, "/collaboration/agents/register", {
      method: "POST",
      body: JSON.stringify({ id: "worker", name: "Worker" }),
    });
    await jsonRequest(baseUrl, "/collaboration/agents/register", {
      method: "POST",
      body: JSON.stringify({ id: "reviewer", name: "Reviewer" }),
    });
    const workflow = await jsonRequest(baseUrl, "/collaboration/workflows", {
      method: "POST",
      body: JSON.stringify({
        instruction: "HTTP handoff",
        stages: [
          { agentId: "worker", role: "worker" },
          { agentId: "reviewer", role: "reviewer" },
        ],
      }),
    });
    const workerStage = workflow.stages[0].id;
    const reviewerStage = workflow.stages[1].id;
    const submitted = await jsonRequest(
      baseUrl,
      `/collaboration/workflows/${workflow.id}/stages/${workerStage}/submit`,
      {
        method: "POST",
        body: JSON.stringify({ agentId: "worker", result: { ok: true } }),
      },
    );
    assert.equal(submitted.currentStageId, reviewerStage);
    const completed = await jsonRequest(
      baseUrl,
      `/collaboration/workflows/${workflow.id}/stages/${reviewerStage}/approve`,
      {
        method: "POST",
        body: JSON.stringify({ agentId: "reviewer", review: { passed: true } }),
      },
    );
    assert.equal(completed.status, "completed");
    const events = await jsonRequest(baseUrl, `/collaboration/workflows/${workflow.id}/events`);
    assert.equal(events.some((event: { type: string }) => event.type === "handoff.created"), true);

    await jsonRequest(baseUrl, "/collaboration/agents/register", {
      method: "POST",
      body: JSON.stringify({ id: "single-agent", name: "Single Agent" }),
    });
    const modelRoute = "/collaboration/agents/single-agent/model";
    const update = (model: unknown) => ({ method: "POST", body: JSON.stringify({ model }) });
    assert.equal((await jsonRequest(baseUrl, modelRoute, update("vendor/model-a"))).model, "vendor/model-a");
    for (const value of [undefined, 42, "../bad", ""]) {
      assert.equal((await fetch(baseUrl + modelRoute, { ...update(value), headers: { "content-type": "application/json" } })).status, 400);
    }
    const single = await jsonRequest(baseUrl, "/collaboration/workflows", {
      method: "POST",
      body: JSON.stringify({
        instruction: "Run this task with one selected Agent",
        stages: [{ agentId: "single-agent", role: "worker" }],
      }),
    });
    const waiting = await jsonRequest(baseUrl, `/collaboration/workflows/${single.id}/start`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    assert.equal(waiting.dispatch, "waiting_agent");
    assert.equal((await jsonRequest(baseUrl, modelRoute, update(null))).model, undefined);
    const inbox = await jsonRequest(baseUrl, "/collaboration/agents/single-agent/inbox");
    assert.equal(inbox[0].stage.model, "vendor/model-a");
    assert.equal(inbox.some((item: { workflow: { id: string } }) => item.workflow.id === single.id), true);
    const completedSingle = await jsonRequest(
      baseUrl,
      `/collaboration/workflows/${single.id}/stages/${single.stages[0].id}/submit`,
      {
        method: "POST",
        body: JSON.stringify({ agentId: "single-agent", result: { ok: true } }),
      },
    );
    assert.equal(completedSingle.status, "completed");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("approved stages dispatch their own saved models and permissions across settings changes", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gallon-models-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = new StateStore(path.join(dir, "state.json"));
  const orchestrator = new Orchestrator({ homeDir: dir, workspace: dir, host: "127.0.0.1", port: 0,
    modelTimeoutMs: 5000, pluginPaths: [], skillRoot: dir, skillAllowlist: [] }, state);
  await orchestrator.initialize();
  const service = new CollaborationService(state, async () => ({ available: true,
    models: ["build", "review"].map(id => ({ id, name: id })) }));
  await state.setConversationModel({ provider: "codex-cli", model: "chat" });
  for (const id of ["build", "review"]) {
    await service.registerAgent({ id, name: id, protocol: "codex", metadata: { sandbox: "workspace-write" }, model: id });
  }
  await assert.rejects(service.setAgentModel("build", "unknown"), /catalog/);
  const create = () => orchestrator.collaboration.createWorkflow({ instruction: "test", stages: [{agentId:"build"},{agentId:"review"}] });
  const flow = await create();
  const approval = await orchestrator.startCollaboration(flow.id);
  assert.equal(approval.dispatch, "waiting_approval");
  assert.deepEqual((state.getApproval(approval.approvalId!)!.preview.stages as {model:string}[]).map(s=>s.model), ["build", "review"]);
  await service.setAgentModel("build", null);
  await service.setAgentModel("review", "");
  assert.deepEqual((await create()).stages.map(s=>s.model), ["chat", ""]);
  await state.setConversationModel({provider:"magpie",model:"other"});
  assert.deepEqual((await create()).stages.map(s=>s.model), ["", ""]);
  const calls: unknown[] = [];
  t.mock.method(ProcessAgentAdapter.prototype, "invoke", async (job: AgentInvocation) => {
    calls.push([job.context?.model, job.context?.sandbox]);
    const text = job.context?.role === "reviewer" ? JSON.stringify({decision:"approved",review:"ok"}) : "done";
    return { status: "completed", result: {text} };
  });
  await orchestrator.startCollaboration(flow.id, approval.approvalId);
  await new Promise(resolve=>setImmediate(resolve));
  const done = service.getWorkflow(flow.id)!;
  assert.equal(done.status, "completed", done.stages.at(-1)?.error);
  assert.deepEqual(calls, [["build","workspace-write"],["review","read-only"]]);
});
