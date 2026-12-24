import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { HttpAgentAdapter } from "../../src/agents/adapters.js";

test("HTTP Agent adapter exchanges JSON", async () => {
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { instruction: string };
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      status: "completed",
      result: { echo: body.instruction },
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No test server address");
  try {
    const result = await new HttpAgentAdapter(
      "fixture",
      `http://127.0.0.1:${address.port}`,
    ).invoke({ taskId: "task_http", instruction: "hello" });
    assert.equal(result.status, "completed");
    assert.deepEqual(result.result, { echo: "hello" });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
