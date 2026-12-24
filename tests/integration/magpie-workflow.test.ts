import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { Orchestrator } from "../../src/core/orchestrator.js";
import { StateStore } from "../../src/state/store.js";
import type { PersonalAgentConfig } from "../../src/types.js";

test("Magpie conversation can dispatch a Gallon worker and return its workflow status", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gallon-magpie-workflow-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let conversationCalls = 0;
  const server = http.createServer(async (request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/v1/models" && request.method === "GET") {
      response.end(JSON.stringify({ data: [{ id: "test/magpie-model", display_name: "Test Magpie Model", owned_by: "test-vendor" }] }));
      return;
    }
    if (request.url !== "/v1/chat/completions" || request.method !== "POST") {
      response.writeHead(404).end(JSON.stringify({ error: "not found" }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      messages?: Array<{ role?: string; content?: string }>;
    };
    conversationCalls++;
    const call = conversationCalls === 1
      ? { id: "call-agents", function: { name: "gallon_list_agents", arguments: "{}" } }
      : conversationCalls === 2
        ? { id: "call-create", function: { name: "gallon_create_workflow", arguments: JSON.stringify({
          instruction: "Inspect the assigned test fixture and report its status.",
          stages: [{ agentId: "worker", role: "worker" }],
        }) } }
        : conversationCalls === 3
          ? (() => {
            const created = body.messages?.filter(message => message.role === "tool").at(-1)?.content;
            const workflowId = created ? (JSON.parse(created) as { workflowId?: string }).workflowId : undefined;
            return { id: "call-start", function: { name: "gallon_start_workflow", arguments: JSON.stringify({ workflowId }) } };
          })()
          : undefined;
    const message = call
      ? { role: "assistant", content: null, tool_calls: [{ type: "function", ...call }] }
      : { role: "assistant", content: "The worker is waiting for a local inbox response." };
    response.end(JSON.stringify({ choices: [{ message }] }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const config: PersonalAgentConfig = {
    homeDir: dir,
    workspace: dir,
    host: "127.0.0.1",
    port: 0,
    modelTimeoutMs: 5_000,
    pluginPaths: [],
    skillRoot: path.join(dir, "skills"),
    skillAllowlist: [],
    magpieBaseUrl: `http://127.0.0.1:${address.port}/v1`,
  };
  const state = new StateStore(path.join(dir, "state.json"));
  const orchestrator = new Orchestrator(config, state);
  await orchestrator.initialize();
  const options = await orchestrator.conversationModelOptions();
  const magpieOption = (options.options as Array<{ provider: string; model: string; supplier: string }>)
    .find(item => item.provider === "magpie" && item.model === "test/magpie-model");
  assert.deepEqual(magpieOption, {
    provider: "magpie", model: "test/magpie-model", supplier: "test-vendor", label: "Test Magpie Model", available: true,
  });
  await orchestrator.collaboration.registerAgent({ id: "worker", name: "Worker", protocol: "local" });
  await orchestrator.setConversationModel({ provider: "magpie", model: "test/magpie-model" });

  const task = await orchestrator.createTask({ instruction: "Delegate this read-only check to a connected Agent." });
  const result = await orchestrator.runTask(task.id);
  assert.equal(result.status, "completed", result.error);
  assert.equal(conversationCalls, 4);
  const workflowId = (result.result as { workflowIds: string[] }).workflowIds[0];
  const workflow = orchestrator.collaboration.getWorkflow(workflowId);
  assert.ok(workflow);
  assert.equal(workflow.status, "active");
  assert.equal(workflow.dispatch, "waiting_agent");
  assert.match((result.result as { text: string }).text, /waiting for a local inbox response/);
});
