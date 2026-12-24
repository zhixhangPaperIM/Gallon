#!/usr/bin/env node

import { spawn } from "node:child_process";
import readline from "node:readline";

const [cliPath = (process.platform === "win32" ? "codex.exe" : "codex"), ...cliArgs] = process.argv.slice(2);
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_ERROR_BYTES = 4096;

function send(value) {
  process.stdout.write(JSON.stringify(value) + "\n");
}

function fail(message, taskId) {
  send({ type: "error", ...(taskId ? { taskId } : {}), message: String(message).slice(0, MAX_ERROR_BYTES) });
  process.exitCode = 1;
}

function promptFor(invocation) {
  const context = invocation.context && typeof invocation.context === "object" ? invocation.context : {};
  const serialized = JSON.stringify({
    taskId: invocation.taskId,
    role: context.role,
    workflowId: context.workflowId,
    stageId: context.stageId,
    instruction: invocation.instruction,
    input: context.input,
    handoff: context.handoff,
    messages: context.messages,
  }, null, 2);
  const conversation = context.gallonMode === "conversation";
  const roleInstruction = conversation
    ? [
      "You are Gallon, the user's local AI conversation model and multi-Agent coordinator.",
      "Answer the user directly when a task does not need delegation. For work that should be carried out by other Agents, use the available Gallon MCP tools to inspect connected Agents, create a worker/reviewer workflow, and start it.",
      "Keep execution and review in Gallon's workflow. Never claim that an Agent accepted, completed, or passed review unless Gallon's returned state confirms it. If the workflow is awaiting approval or an Agent result, tell the user exactly what it is waiting for.",
      "Summarize verified Agent results for the user. Do not modify workspace files in this conversation; delegated workers run under Gallon's approval flow.",
    ].join(" ")
    : [
      "You are an Agent assigned one stage in Gallon's local collaboration workflow.",
      "Complete only the assigned stage in the current workspace. Use the provided input and handoff as task context. Do not create a nested workflow or claim work you did not verify.",
      "Return a concise, factual result. For a reviewer stage, return a JSON object with decision set to approved or rejected and a short review string.",
    ].join(" ");
  const sandbox = context.sandbox === "read-only" ? "read-only" : "workspace-write";
  const model = typeof context.model === "string" && context.model.trim() ? context.model.trim() : undefined;
  const prompt = `${roleInstruction}\n\nGallon task payload:\n${serialized}`;
  return {
    prompt,
    sandbox,
    model,
    taskId: typeof invocation.taskId === "string" ? invocation.taskId : undefined,
  };
}

async function main() {
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let invocation;
  for await (const line of lines) {
    if (!line.trim()) continue;
    try {
      invocation = JSON.parse(line);
    } catch {
      fail("Expected one JSONL invocation");
      return;
    }
    break;
  }
  if (!invocation || typeof invocation !== "object" || invocation.type !== "start"
    || typeof invocation.instruction !== "string" || !invocation.instruction.trim()) {
    fail("Missing Codex CLI task invocation", invocation?.taskId);
    return;
  }

  const task = promptFor(invocation);
  const args = [
    ...cliArgs,
    "--config", 'approval_policy="never"',
    "exec",
    "--json",
    "--ephemeral",
    "--sandbox", task.sandbox,
    "--no-subagents",
    "--color", "never",
    ...(task.model ? ["--model", task.model] : []),
    "-C", process.cwd(),
    task.prompt,
  ];
  const child = spawn(cliPath, args, {
    cwd: process.cwd(),
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let bytes = 0;
  let finalText;
  let failure;
  let stderr = "";
  let pending = "";

  const consume = (line) => {
    if (!line.trim()) return;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      failure = "Codex CLI returned invalid JSONL";
      child.kill();
      return;
    }
    if (event.type === "item.completed" && event.item?.type === "agent_message"
      && typeof event.item.text === "string") {
      finalText = event.item.text;
    } else if (event.type === "turn.failed") {
      failure = typeof event.error?.message === "string" ? event.error.message : "Codex CLI turn failed";
    }
  };

  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    bytes += Buffer.byteLength(chunk);
    if (bytes > MAX_OUTPUT_BYTES) {
      failure = "Codex CLI output exceeded the size limit";
      child.kill();
      return;
    }
    const values = (pending + chunk).split(/\r?\n/);
    pending = values.pop() ?? "";
    for (const line of values) consume(line);
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    if (stderr.length < MAX_ERROR_BYTES) stderr += chunk.slice(0, MAX_ERROR_BYTES - stderr.length);
  });
  child.once("error", (error) => { failure = `Could not start Codex CLI: ${error.message}`; });
  const stop = () => child.kill();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const code = await new Promise((resolve) => child.once("close", resolve));
  process.removeListener("SIGINT", stop);
  process.removeListener("SIGTERM", stop);
  if (pending.trim()) consume(pending);

  if (failure || code !== 0) {
    fail(failure || stderr.trim() || `Codex CLI exited with code ${code}`, task.taskId);
    return;
  }
  if (typeof finalText !== "string" || !finalText.trim()) {
    fail("Codex CLI finished without a final response", task.taskId);
    return;
  }
  send({ type: "result", taskId: task.taskId, result: { text: finalText.trim() } });
}

main().catch((error) => fail(error instanceof Error ? error.message : String(error)));
