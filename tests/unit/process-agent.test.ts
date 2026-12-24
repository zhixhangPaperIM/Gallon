import test from "node:test";
import assert from "node:assert/strict";
import process from "node:process";
import { ProcessAgentAdapter } from "../../src/agents/adapters.js";

test("process agent consumes JSONL and returns a result", async () => {
  const script = [
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', d => {",
    "  const input = JSON.parse(d.trim());",
    "  process.stdout.write(JSON.stringify({type:'result', result:{echo:input.instruction}})+'\\n');",
    "});",
  ].join("");
  const result = await new ProcessAgentAdapter(
    "fixture",
    process.execPath,
    ["-e", script],
  ).invoke({
    taskId: "task_test",
    instruction: "hello",
  });
  assert.equal(result.status, "completed");
  assert.deepEqual(result.result, { echo: "hello" });
});
