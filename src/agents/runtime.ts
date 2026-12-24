import { realpath } from "node:fs/promises";
import path from "node:path";
import type { AgentInvocation, InvocationContext, PluginResult } from "../types.js";
import { HttpAgentAdapter, ProcessAgentAdapter } from "./adapters.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

// Check the requested path before looking it up, then account for symlinks and junctions.
async function workspaceDirectory(workspace: string, requested: string): Promise<string> {
  const root = path.resolve(workspace);
  const target = path.resolve(root, requested);
  if (!inside(root, target)) throw new Error("cwd is outside the workspace");
  const [actualRoot, actualTarget] = await Promise.all([realpath(root), realpath(target)]);
  if (!inside(actualRoot, actualTarget)) throw new Error("cwd resolves outside the workspace");
  return actualTarget;
}

async function runAgent(
  kind: "http" | "process",
  raw: unknown,
  context: InvocationContext,
): Promise<PluginResult> {
  if (context.signal?.aborted) {
    const error = "Agent cancelled";
    return { ok: false, data: { status: "cancelled", error }, error };
  }
  if (!isRecord(raw)) return { ok: false, error: "Agent input must be an object" };
  const { agentId = kind + "-agent", instruction, capabilities, timeoutMs } = raw;
  if (typeof agentId !== "string" || !agentId.trim()) return { ok: false, error: "Invalid agentId" };
  if (typeof instruction !== "string" || !instruction.trim()) {
    return { ok: false, error: "instruction is required" };
  }
  if (raw.context !== undefined && !isRecord(raw.context)) {
    return { ok: false, error: "context must be an object" };
  }
  if (capabilities !== undefined && !strings(capabilities)) {
    return { ok: false, error: "capabilities must be a string array" };
  }
  if (timeoutMs !== undefined && typeof timeoutMs !== "number") {
    return { ok: false, error: "Invalid timeoutMs" };
  }
  const invocation: AgentInvocation = {
    taskId: context.taskId, instruction, context: raw.context, capabilities, timeoutMs,
  };
  let adapter;
  if (kind === "http") {
    if (typeof raw.endpoint !== "string" || !raw.endpoint.trim()) {
      return { ok: false, error: "endpoint is required" };
    }
    adapter = new HttpAgentAdapter(agentId, raw.endpoint, timeoutMs);
  } else {
    const { command, args = [], cwd = "." } = raw;
    if (typeof command !== "string" || !command.trim()) return { ok: false, error: "command is required" };
    if (!strings(args)) return { ok: false, error: "args must be a string array" };
    if (typeof cwd !== "string" || !cwd.trim()) return { ok: false, error: "Invalid cwd" };
    try {
      const directory = await workspaceDirectory(context.cwd, cwd);
      adapter = new ProcessAgentAdapter(agentId, command, args, directory, timeoutMs);
    } catch {
      return { ok: false, error: "Invalid cwd or path outside the workspace" };
    }
  }
  const result = await adapter.invoke(invocation, context.signal);
  return { ok: result.status === "completed", data: result, error: result.error };
}

export async function httpAgentRunner(raw: unknown, context: InvocationContext): Promise<PluginResult> {
  return runAgent("http", raw, context);
}

export async function processAgentRunner(raw: unknown, context: InvocationContext): Promise<PluginResult> {
  return runAgent("process", raw, context);
}
