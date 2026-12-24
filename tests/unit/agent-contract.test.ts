import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { realpath } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import { HttpAgentAdapter, ProcessAgentAdapter } from "../../src/agents/adapters.js";
import { httpAgentRunner, processAgentRunner } from "../../src/agents/runtime.js";

const task = { taskId: "contract", instruction: "hello" };
const context = { taskId: task.taskId, cwd: process.cwd() };

async function fixture(t: TestContext, handle: http.RequestListener): Promise<string> {
  const server = http.createServer((req, res) => {
    req.resume();
    handle(req, res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return "http://127.0.0.1:" + address.port;
}

function json(res: http.ServerResponse, body: unknown, status = 200): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

test("HTTP rejects malformed JSON, invalid envelopes and mismatched tasks", async (t) => {
  const invalid = [null, [], {}, { status: "unknown" }, { status: "completed" },
    { error: "conflict" }, { error: 4 }, { events: [null] }, { events: [[]] },
    { toolCalls: {} }, { taskId: "other" }, { status: "pending" }];
  const endpoint = await fixture(t, (req, res) => {
    if (req.url === "/broken") return res.end("{bad");
    if (req.url === "/html") return res.writeHead(503).end("service unavailable");
    if (req.url === "/big") return json(res, { status: "completed", result: "x".repeat(1_048_576) });
    const value = invalid[Number(req.url?.slice(1))];
    json(res, value && !Array.isArray(value) && Object.keys(value).length && !("status" in value)
      ? { status: "completed", result: true, ...value } : value);
  });
  const invoke = (route: string) => new HttpAgentAdapter("mock", endpoint + route, 3000).invoke(task);
  for (const index of invalid.keys()) {
    assert.equal((await invoke("/" + index)).status, "failed", JSON.stringify(invalid[index]));
  }
  assert.match((await invoke("/broken")).error!, /JSON/);
  assert.match((await invoke("/html")).error!, /503/);
  assert.match((await invoke("/big")).error!, /limit/);
});

test("HTTP bounds diagnostics, preserves cancellation and never accepts HTTP failure as success", async (t) => {
  const endpoint = await fixture(t, (req, res) => {
    if (req.url === "/error") return json(res, { status: "completed", result: 1 }, 400);
    json(res, {
      status: "cancelled", error: "e".repeat(9000),
      events: Array.from({ length: 500 }, (_, index) => ({ index })),
    });
  });
  const result = await new HttpAgentAdapter("mock", endpoint).invoke(task);
  assert.equal(result.status, "cancelled");
  assert.equal(result.events?.length, 100);
  assert.equal(result.error?.length, 4096);
  const failure = await httpAgentRunner({ ...task, endpoint: endpoint + "/error" }, context);
  assert.equal(failure.ok, false);
  assert.match(failure.error!, /400/);
});

test("HTTP polls same-origin Location and relative pollUrl with GET, retaining events", async (t) => {
  const calls: string[] = [];
  const endpoint = await fixture(t, (req, res) => {
    calls.push(req.method + " " + req.url);
    if (req.url === "/") return res.writeHead(202, { location: "/jobs/1", "retry-after": "0" }).end();
    if (req.url === "/jobs/1") return json(res, { status: "running", pollUrl: "done", events: [{ step: 1 }] });
    json(res, { status: "completed", result: false, events: [{ step: 2 }] });
  });
  const result = await new HttpAgentAdapter("mock", endpoint, 3000).invoke(task);
  assert.deepEqual(calls, ["POST /", "GET /jobs/1", "GET /jobs/done"]);
  assert.deepEqual(result, { status: "completed", result: false, events: [{ step: 1 }, { step: 2 }] });
});

test("HTTP refuses cross-origin polling and redirects without contacting the target", async (t) => {
  let visits = 0;
  const target = await fixture(t, (_req, res) => {
    visits++;
    json(res, { status: "completed", result: true });
  });
  const endpoint = await fixture(t, (req, res) => {
    if (req.url === "/redirect") return res.writeHead(307, { location: target }).end();
    json(res, { status: "pending", pollUrl: target }, 202);
  });
  for (const route of ["/", "/redirect"]) {
    const result = await new HttpAgentAdapter("mock", endpoint + route).invoke(task);
    assert.equal(result.status, "failed");
  }
  assert.equal(visits, 0);
});

test("HTTP distinguishes pre-cancellation, cancellation during body read, and polling timeout", async (t) => {
  let requests = 0;
  const controller = new AbortController();
  const endpoint = await fixture(t, (req, res) => {
    requests++;
    if (req.url === "/body") {
      res.write("{");
      setImmediate(() => controller.abort());
      return;
    }
    res.setHeader("retry-after", "30");
    json(res, { status: "pending", pollUrl: "/wait" }, 202);
  });
  const agent = new HttpAgentAdapter("mock", endpoint, 3000);
  assert.equal((await agent.invoke(task, AbortSignal.abort())).status, "cancelled");
  for (const timeoutMs of [0, -1, Infinity, NaN, 1.5, 2 ** 31]) {
    assert.match((await agent.invoke({ ...task, timeoutMs })).error!, /timeoutMs/);
  }
  assert.equal(requests, 0);
  const result = await new HttpAgentAdapter("mock", endpoint + "/body", 3000).invoke(task, controller.signal);
  assert.equal(result.status, "cancelled");
  assert.match((await agent.invoke({ ...task, timeoutMs: 200 })).error!, /timed out/);
  assert.equal(requests, 2);
});

function processMock(script: string, timeoutMs = 3000) {
  return new ProcessAgentAdapter("mock", process.execPath, ["-e", "process.stdin.resume();" + script], undefined, timeoutMs);
}

const success = "console.log(JSON.stringify({type:'result',result:42}));";

test("process waits for close, even after a result, and bounds stderr", async () => {
  const script = success + "process.stderr.write('detail:' + 'x'.repeat(20000));process.exitCode = 7;";
  const result = await processMock(script).invoke(task);
  assert.equal(result.status, "failed");
  assert.match(result.error!, /code 7.*detail:/);
  assert.ok(result.error!.length <= 4096);
  assert.equal(result.result, undefined);
});

test("process rejects missing, malformed, and conflicting terminal messages", async () => {
  for (const line of ["", "noise", "null", "[]", "{}", '{"type":"result"}',
    '{"type":"error","message":1}', '{"type":"event","event":"progress"}',
    '{"type":"result","result":1,"taskId":"other"}']) {
    const result = await processMock("console.log(" + JSON.stringify(line) + ");").invoke(task);
    assert.equal(result.status, "failed", line);
    assert.match(result.error!, /JSONL|taskId/);
  }
  assert.equal((await processMock(success + success).invoke(task)).status, "failed");
  const failure = await processMock("console.log(JSON.stringify({type:'error',message:'refused'}));").invoke(task);
  assert.equal(failure.error, "refused");
});

test("process keeps bounded events and accepts a final line without newline", async () => {
  const script = [
    "for (let i = 0; i < 500; i++) console.log(JSON.stringify({type:'event',event:'progress',i}));",
    "process.stdout.write(JSON.stringify({type:'result',result:'完成'}));",
  ].join("");
  const result = await processMock(script).invoke(task);
  assert.equal(result.status, "completed");
  assert.equal(result.result, "完成");
  assert.equal(result.events?.length, 100);
  assert.deepEqual(result.events?.[0], { type: "event", event: "progress", i: 0 });
  const huge = await processMock("process.stdout.write('x'.repeat(1100000));").invoke(task);
  assert.match(huge.error!, /limit/);
});

test("process handles spawn failure, pre-cancellation, live abort, and hanging after result", async () => {
  const missing = new ProcessAgentAdapter("mock", path.join(context.cwd, "nonexistent-agent-contract-test"));
  assert.equal((await missing.invoke(task, AbortSignal.abort())).status, "cancelled");
  assert.equal((await missing.invoke(task)).status, "failed");
  const agent = processMock(success + "setInterval(() => {}, 1000);");
  assert.equal((await agent.invoke(task, AbortSignal.timeout(100))).status, "cancelled");
  const result = await agent.invoke({ ...task, timeoutMs: 400 });
  assert.equal(result.status, "failed");
  assert.match(result.error!, /timed out/);
});

test("runner resolves cwd within the workspace and only passes allowed environment variables", async () => {
  const script = [
    "process.stdin.resume();",
    "console.log(JSON.stringify({type:'result',result:{cwd:process.cwd(),",
    "hasPath:!!process.env.PATH,leaked:'PAPERIM_CONTRACT_SENTINEL' in process.env}}));",
  ].join("");
  const input = { ...task, command: process.execPath, args: ["-e", script], cwd: "tests/unit" };
  const previous = process.env.PAPERIM_CONTRACT_SENTINEL;
  process.env.PAPERIM_CONTRACT_SENTINEL = "mock";
  try {
    const result = await processAgentRunner(input, context);
    assert.equal(result.ok, true, result.error);
    assert.deepEqual((result.data as { result: unknown }).result, {
      cwd: await realpath("tests/unit"), hasPath: true, leaked: false,
    });
  } finally {
    if (previous === undefined) delete process.env.PAPERIM_CONTRACT_SENTINEL;
    else process.env.PAPERIM_CONTRACT_SENTINEL = previous;
  }
  for (const cwd of ["..", path.dirname(context.cwd), "", 12]) {
    const result = await processAgentRunner({ ...input, cwd }, context);
    assert.equal(result.ok, false);
    assert.match(result.error!, /cwd/);
  }
  assert.match((await processAgentRunner({ ...input, args: [1] }, context)).error!, /args/);
  assert.match((await httpAgentRunner({ ...task, endpoint: "file:///invalid" }, context)).error!, /HTTP/);
});
