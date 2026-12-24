import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentAdapter, AgentInvocation, AgentResult } from "../types.js";

const MAX_BYTES = 1_048_576;
const MAX_EVENTS = 100;
const MAX_EVENT_BYTES = 65_536;
const MAX_ERROR = 4096;

type Message = Record<string, unknown>;

function isMessage(value: unknown): value is Message {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function failed(error: string): AgentResult {
  return { status: "failed", error: error.slice(0, MAX_ERROR) };
}

class EventBuffer {
  readonly items: Message[] = [];
  private remaining = MAX_EVENT_BYTES;

  add(event: Message): void {
    if (this.items.length >= MAX_EVENTS || this.remaining <= 0) return;
    const size = Buffer.byteLength(JSON.stringify(event));
    if (size > this.remaining) return;
    this.remaining -= size;
    this.items.push(event);
  }
}

async function invokeWithDeadline(
  name: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  run: (signal: AbortSignal, events: EventBuffer) => Promise<AgentResult>,
): Promise<AgentResult> {
  const cancelled: AgentResult = { status: "cancelled", error: name + " cancelled" };
  if (signal?.aborted) return cancelled;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    return failed("Invalid timeoutMs: expected a positive 32-bit integer");
  }
  const timer = new AbortController();
  const deadline = signal ? AbortSignal.any([signal, timer.signal]) : timer.signal;
  const timeout = setTimeout(() => timer.abort(), timeoutMs);
  const events = new EventBuffer();
  let result: AgentResult;
  try {
    result = await run(deadline, events);
  } catch (error) {
    result = failed(name + ": " + (error instanceof Error ? error.message : "invocation failed"));
  } finally {
    clearTimeout(timeout);
  }
  if (deadline.aborted) result = timer.signal.aborted ? failed(name + " timed out") : cancelled;
  if (events.items.length) result.events = events.items;
  return result;
}

function httpUrl(value: string, base?: URL): URL {
  const url = new URL(value, base);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Expected HTTP(S) URL without credentials");
  }
  if (base && url.origin !== base.origin) throw new Error("Polling URL must be same-origin");
  return url;
}

async function readResponse(response: Response): Promise<Message> {
  const reader = response.body?.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  if (reader) {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BYTES) {
          void reader.cancel().catch(() => {});
          throw new Error("Response exceeds the size limit");
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
  }
  if (size === 0 && response.status === 202) return {};
  const mediaType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (mediaType && mediaType !== "application/json" && !mediaType.endsWith("+json")) {
    throw new Error("Expected a JSON response");
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("Invalid JSON response");
  }
  if (!isMessage(body)) throw new Error("Expected a JSON object");
  return body;
}

function httpResult(body: Message): AgentResult {
  const { status, result, error, toolCalls } = body;
  if (toolCalls !== undefined && !Array.isArray(toolCalls)) return failed("Invalid HTTP Agent toolCalls");
  if (error !== undefined && typeof error !== "string") return failed("Invalid HTTP Agent error");
  if (status === "completed") {
    if (error || (!Object.hasOwn(body, "result") && !toolCalls?.length)) {
      return failed("Invalid HTTP Agent completed result");
    }
    return { status, result, ...(toolCalls && { toolCalls }) };
  }
  if (status === "failed" || status === "cancelled") {
    return { status, error: error?.trim().slice(0, MAX_ERROR) || "HTTP Agent " + status };
  }
  return failed("Invalid HTTP Agent response status");
}

export class HttpAgentAdapter implements AgentAdapter {
  readonly kind = "http" as const;

  constructor(
    readonly id: string,
    private readonly endpoint: string,
    private readonly timeoutMs = 120_000,
  ) {}

  async invoke(invocation: AgentInvocation, signal?: AbortSignal): Promise<AgentResult> {
    return invokeWithDeadline("HTTP Agent", invocation.timeoutMs ?? this.timeoutMs, signal, async (deadline, events) => {
      let url = httpUrl(this.endpoint);
      let polling = false;
      while (true) {
        const response = await fetch(url, {
          ...(!polling && {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(invocation),
          }),
          signal: deadline,
          redirect: "manual",
        });
        const httpError = "HTTP Agent returned " + response.status;
        let body: Message;
        try {
          body = await readResponse(response);
        } catch (error) {
          if (!response.ok) return failed(httpError);
          throw error;
        }
        if (body.taskId !== undefined && body.taskId !== invocation.taskId) {
          return failed("HTTP Agent taskId mismatch");
        }
        if (body.events !== undefined) {
          if (!Array.isArray(body.events) || !body.events.every(isMessage)) {
            return failed("Invalid HTTP Agent events");
          }
          for (const event of body.events) events.add(event);
        }
        if (!response.ok) {
          return failed(httpError + (typeof body.error === "string" ? ": " + body.error : ""));
        }
        const pending = body.status === "pending" || body.status === "running" || body.status === "accepted"
          || (response.status === 202 && body.status === undefined);
        if (!pending) return httpResult(body);
        const target = body.pollUrl ?? body.statusUrl ?? response.headers.get("location");
        if (target !== null) {
          if (typeof target !== "string" || !target.trim()) return failed("Invalid HTTP Agent polling URL");
          url = httpUrl(target, url);
        } else if (!polling) {
          return failed("Missing HTTP Agent polling URL");
        }
        polling = true;
        // Every GET and wait shares the original deadline, including reading the body.
        const retry = response.headers.get("retry-after");
        const wait = retry && /^\d+$/.test(retry) ? Number(retry) * 1000 : 250;
        await delay(Math.max(100, Math.min(wait, 2_147_483_647)), undefined, { signal: deadline });
      }
    });
  }
}

function agentEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "SystemRoot", "WINDIR", "PATHEXT", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export class ProcessAgentAdapter implements AgentAdapter {
  readonly kind = "process" as const;

  constructor(
    readonly id: string,
    private readonly command: string,
    private readonly args: string[] = [],
    private readonly cwd?: string,
    private readonly timeoutMs = 120_000,
    private readonly additionalEnv: NodeJS.ProcessEnv = {},
  ) {}

  async invoke(invocation: AgentInvocation, signal?: AbortSignal): Promise<AgentResult> {
    return invokeWithDeadline("Process Agent", invocation.timeoutMs ?? this.timeoutMs, signal, async (deadline, events) => {
      const start = JSON.stringify({ ...invocation, type: "start" }) + "\n";
      deadline.throwIfAborted();
      return new Promise<AgentResult>((resolve) => {
        const child = spawn(this.command, this.args, {
          cwd: this.cwd,
          shell: false,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          env: { ...agentEnvironment(), ...this.additionalEnv },
        });
        let settled = false;
        let terminal: AgentResult | undefined;
        let stderr = "";
        let pending = "";
        let bytes = 0;
        let inputError = false;
        const finish = (result: AgentResult) => {
          if (settled) return;
          settled = true;
          deadline.removeEventListener("abort", abort);
          resolve(result);
        };
        const stop = (reason: string) => {
          if (settled) return;
          finish(failed(reason));
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        };
        const abort = () => stop("Process Agent aborted");
        deadline.addEventListener("abort", abort, { once: true });
        child.on("error", (error) => stop("Process Agent: " + error.message));
        // A child that exits immediately can close stdin before its exit code arrives.
        child.stdin.on("error", () => { inputError = true; });
        child.stdout.on("error", () => stop("Process Agent stdout error"));
        child.stderr.on("error", () => stop("Process Agent stderr error"));
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
          if (stderr.length < MAX_ERROR) stderr += chunk.slice(0, MAX_ERROR - stderr.length);
        });
        const consume = (line: string) => {
          if (settled || !line.trim()) return;
          if (terminal) return stop("Unexpected JSONL after terminal message");
          try {
            const message: unknown = JSON.parse(line);
            if (!isMessage(message)) return stop("Expected a JSONL object");
            if (message.taskId !== undefined && message.taskId !== invocation.taskId) {
              return stop("Process Agent taskId mismatch");
            }
            switch (message.type) {
              case "event":
                if (typeof message.event !== "string" || !message.event.trim()) return stop("Invalid JSONL event");
                events.add(message);
                break;
              case "result":
                if (!Object.hasOwn(message, "result")) return stop("Missing JSONL result");
                terminal = { status: "completed", result: message.result };
                break;
              case "error":
                if (typeof message.message !== "string" || !message.message.trim()) return stop("Invalid JSONL error");
                terminal = failed(message.message);
                break;
              default:
                stop("Unknown JSONL message type");
            }
          } catch {
            stop("Invalid Process Agent JSONL");
          }
        };
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
          if (settled) return;
          bytes += Buffer.byteLength(chunk);
          if (bytes > MAX_BYTES) return stop("Process Agent stdout exceeds the size limit");
          const lines = (pending + chunk).split("\n");
          pending = lines.pop()!;
          for (const line of lines) {
            consume(line);
            if (settled) return;
          }
        });
        child.on("close", (code, exitSignal) => {
          if (settled) return;
          consume(pending);
          if (code !== 0) {
            const reason = exitSignal ? "signal " + exitSignal : "code " + code;
            const detail = terminal?.error || stderr.trim();
            finish(failed("Process Agent exited with " + reason + (detail ? ": " + detail : "")));
          } else if (inputError) {
            finish(failed("Process Agent stdin error"));
          } else {
            finish(terminal ?? failed("Process Agent exited without a JSONL result"));
          }
        });
        child.stdin.end(start);
      });
    });
  }
}
