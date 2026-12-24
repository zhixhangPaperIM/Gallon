import test from "node:test";
import assert from "node:assert/strict";
import process from "node:process";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { CodexCliModelProvider, codexCliEnvironment, parseCodexModelCatalog } from "../../src/model/provider.js";

test("Codex model catalog accepts CLI slugs and filters invalid entries", () => {
  assert.deepEqual(parseCodexModelCatalog(JSON.stringify([
    { slug: "gpt-6.3-astra", display_name: "GPT 6.3 Astra" },
    { id: "local/model-1", name: "Local Model" },
    { slug: "../invalid", display_name: "Ignore" },
    { slug: "gpt-6.3-astra", display_name: "Duplicate" },
    null,
  ])), [
    { id: "gpt-6.3-astra", name: "Duplicate" },
    { id: "local/model-1", name: "Local Model" },
  ]);
});

test("Codex++ provider uses read-only conversations and preserves delegated sandbox scope", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gallon-codex-fixture-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fakeCli = path.join(dir, "fake-codex.mjs");
  await writeFile(fakeCli, [
    "const index = process.argv.indexOf('--sandbox');",
    "const modelIndex = process.argv.indexOf('--model');",
    "const prompt = process.argv.at(-1);",
    "const text = JSON.stringify({sandbox:process.argv[index+1],model:process.argv[modelIndex+1],prompt});",
    "console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text}}));",
  ].join(""));
  const provider = new CodexCliModelProvider(dir, 10_000, "gpt-6.3-astra", process.execPath, [fakeCli]);

  const conversation = await provider.chat({
    taskId: "conversation-test",
    instruction: "Answer the user and do not write files.",
    context: { sandbox: "workspace-write" },
  });
  assert.equal(conversation.status, "completed", conversation.error);
  const conversationResult = JSON.parse((conversation.result as { text: string }).text) as {
    sandbox: string; model: string; prompt: string;
  };
  assert.equal(conversationResult.sandbox, "read-only");
  assert.equal(conversationResult.model, "gpt-6.3-astra");
  assert.match(conversationResult.prompt, /You are Gallon/);

  const worker = await provider.chat({
    taskId: "worker-test",
    instruction: "Inspect the assigned files.",
    context: { gallonMode: "agent", sandbox: "workspace-write", role: "worker" },
  });
  assert.equal(worker.status, "completed", worker.error);
  const workerResult = JSON.parse((worker.result as { text: string }).text) as { sandbox: string; prompt: string };
  assert.equal(workerResult.sandbox, "workspace-write");
  assert.match(workerResult.prompt, /one stage in Gallon's local collaboration workflow/);
});

test("Codex subprocess environment exposes profile and routing variables, not unrelated secrets", () => {
  const environment = codexCliEnvironment("codex-test", {
    CODEX_HOME: "C:\\test-codex-home",
    USERPROFILE: "C:\\test-user",
    HTTPS_PROXY: "http://127.0.0.1:8080",
    PRIVATE_TEST_SECRET: "do-not-forward",
  });
  assert.equal(environment.CODEX_HOME, "C:\\test-codex-home");
  assert.equal(environment.USERPROFILE, "C:\\test-user");
  assert.equal(environment.CODEX_CLI_PATH, "codex-test");
  assert.equal(environment.HTTPS_PROXY, "http://127.0.0.1:8080");
  assert.equal(environment.PRIVATE_TEST_SECRET, undefined);
});
