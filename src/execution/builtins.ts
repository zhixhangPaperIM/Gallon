import path from "node:path";
import { spawn } from "node:child_process";
import { access, appendFile, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import type { InvocationContext, PluginResult } from "../types.js";
import { isWithinRoot, redactHeaders } from "../util.js";
import { PluginRegistry } from "../plugins/registry.js";
import { StateStore } from "../state/store.js";

interface FileInput {
  action: "file.list" | "file.read" | "file.search" | "file.write" | "file.delete";
  path?: string;
  root?: string;
  pattern?: string;
  content?: string;
}

interface ShellInput {
  action: "shell.run";
  argv: string[];
  cwd?: string;
  env?: Record<string, string>;
}

interface HttpInput {
  action: "http.request";
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
}

interface GitInput {
  action: "git.run";
  args: string[];
  cwd?: string;
}

function inputObject(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object") throw new Error("Plugin input must be an object");
  return input as Record<string, unknown>;
}

function pathFromInput(input: FileInput, context: InvocationContext): string {
  if (typeof input.path !== "string" && typeof input.root !== "string") {
    throw new Error("A path or root is required");
  }
  const candidate = input.path ?? input.root;
  if (!candidate) throw new Error("A path or root is required");
  const resolved = path.resolve(context.cwd, candidate);
  if (process.env.PERSONAL_AGENT_ALLOW_OUTSIDE_WORKSPACE !== "1"
    && !isWithinRoot(resolved, context.cwd)) {
    throw new Error(`Path is outside the workspace: ${resolved}`);
  }
  return resolved;
}

async function runCommand(
  argv: string[],
  cwd: string,
  env: Record<string, string> = {},
  timeoutMs = 120_000,
): Promise<PluginResult> {
  if (!Array.isArray(argv) || argv.length === 0 || argv.some((item) => typeof item !== "string")) {
    return { ok: false, error: "argv must be a non-empty string array" };
  }
  return new Promise((resolve) => {
    const [command, ...args] = argv;
    const child = spawn(command, args, {
      cwd,
      shell: false,
      windowsHide: true,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => {
      child.kill();
      resolve({ ok: false, error: "Command timed out", data: { stdout, stderr } });
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("error", (error) => {
      clearTimeout(timeout);
      resolve({ ok: false, error: error.message, data: { stdout, stderr } });
    });
    child.on("close", (code) => {
      clearTimeout(timeout);
      resolve({
        ok: code === 0,
        error: code === 0 ? undefined : `Command exited with code ${code}`,
        data: { code, stdout, stderr },
      });
    });
  });
}

async function filesRunner(raw: unknown, context: InvocationContext): Promise<PluginResult> {
  const input = inputObject(raw) as unknown as FileInput;
  const target = pathFromInput(input, context);
  switch (input.action) {
    case "file.list": {
      const entries = await readdir(target, { withFileTypes: true });
      return {
        ok: true,
        data: entries.map((entry) => ({
          name: entry.name,
          type: entry.isDirectory() ? "directory" : "file",
        })),
      };
    }
    case "file.read": {
      const content = await readFile(target, "utf8");
      return { ok: true, data: { path: target, content } };
    }
    case "file.search": {
      const root = input.root ? pathFromInput(input, context) : target;
      const pattern = input.pattern ?? "";
      const results: string[] = [];
      async function visit(directory: string): Promise<void> {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
          const fullPath = path.join(directory, entry.name);
          if (entry.isDirectory()) await visit(fullPath);
          else if (!pattern || entry.name.includes(pattern)) results.push(fullPath);
          if (results.length >= 500) return;
        }
      }
      await visit(root);
      return { ok: true, data: results };
    }
    case "file.write": {
      if (typeof input.content !== "string") throw new Error("content is required");
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, input.content, "utf8");
      return { ok: true, data: { path: target, bytes: Buffer.byteLength(input.content) } };
    }
    case "file.delete": {
      const { rm } = await import("node:fs/promises");
      await rm(target, { recursive: true, force: false });
      return { ok: true, data: { path: target } };
    }
    default:
      return { ok: false, error: `Unsupported file action: ${String(input.action)}` };
  }
}

async function shellRunner(raw: unknown, context: InvocationContext): Promise<PluginResult> {
  const input = inputObject(raw) as unknown as ShellInput;
  const cwd = input.cwd ? path.resolve(context.cwd, input.cwd) : context.cwd;
  if (!isWithinRoot(cwd, context.cwd)
    && process.env.PERSONAL_AGENT_ALLOW_OUTSIDE_WORKSPACE !== "1") {
    return { ok: false, error: `Command cwd is outside the workspace: ${cwd}` };
  }
  return runCommand(input.argv, cwd, input.env);
}

async function httpRunner(raw: unknown, _context: InvocationContext): Promise<PluginResult> {
  const input = inputObject(raw) as unknown as HttpInput;
  if (!input.url || typeof input.url !== "string") return { ok: false, error: "url is required" };
  const method = (input.method ?? "GET").toUpperCase();
  const response = await fetch(input.url, {
    method,
    headers: input.headers,
    body: input.body === undefined ? undefined : JSON.stringify(input.body),
  });
  const text = await response.text();
  let body: unknown = text;
  try { body = JSON.parse(text); } catch { /* preserve text */ }
  return {
    ok: response.ok,
    error: response.ok ? undefined : `HTTP request failed with ${response.status}`,
    data: {
      status: response.status,
      headers: redactHeaders(Object.fromEntries(response.headers.entries())),
      request: { method, url: input.url, headers: redactHeaders(input.headers) },
      body: typeof text === "string" ? text.slice(0, 1_000_000) : body,
    },
  };
}

async function gitRunner(raw: unknown, context: InvocationContext): Promise<PluginResult> {
  const input = inputObject(raw) as unknown as GitInput;
  const args = input.args ?? [];
  if (!Array.isArray(args) || args.some((item) => typeof item !== "string")) {
    return { ok: false, error: "git args must be a string array" };
  }
  const cwd = input.cwd ? path.resolve(context.cwd, input.cwd) : context.cwd;
  return runCommand(["git", ...args], cwd);
}

async function browserRunner(raw: unknown, context: InvocationContext): Promise<PluginResult> {
  const input = inputObject(raw);
  if (Array.isArray(input.argv)) return runCommand(input.argv as string[], context.cwd);
  return {
    ok: false,
    error: "Browser connector is not configured. Pass an explicit argv bridge or install Playwright CLI.",
  };
}

async function connectorPlaceholder(raw: unknown, _context: InvocationContext): Promise<PluginResult> {
  return {
    ok: false,
    error: "This connector is registered but requires a provider-specific adapter.",
    data: { requested: raw },
  };
}

export function registerBuiltinRunners(registry: PluginRegistry, _state: StateStore): void {
  registry.registerRunner("builtin.files", filesRunner);
  registry.registerRunner("builtin.shell", shellRunner);
  registry.registerRunner("builtin.http", httpRunner);
  registry.registerRunner("builtin.git", gitRunner);
  registry.registerRunner("builtin.browser", browserRunner);
  registry.registerRunner("builtin.speech", connectorPlaceholder);
  registry.registerRunner("builtin.media", connectorPlaceholder);
}

export function actionNeedsApproval(pluginId: string, action: string, input: unknown): boolean {
  if (pluginId === "builtin.files" && ["file.list", "file.read", "file.search"].includes(action)) {
    return false;
  }
  if (pluginId === "builtin.http") {
    const method = String((inputObject(input).method ?? "GET")).toUpperCase();
    return !["GET", "HEAD"].includes(method);
  }
  if (pluginId === "builtin.git") {
    const args = inputObject(input).args;
    const first = Array.isArray(args) ? String(args[0] ?? "") : "";
    return !["status", "diff", "log", "show", "branch", "rev-parse"].includes(first);
  }
  if (pluginId === "builtin.browser" && action === "browser.read") return false;
  if (pluginId === "builtin.speech" && action === "speech.transcribe") return false;
  if (pluginId === "builtin.media" && action === "media.inspect") return false;
  return true;
}

export function previewForInvocation(
  pluginId: string,
  action: string,
  input: unknown,
  cwd: string,
): Record<string, unknown> {
  if (pluginId === "builtin.shell") {
    const value = inputObject(input) as unknown as ShellInput;
    return { command: value.argv, cwd: value.cwd ? path.resolve(cwd, value.cwd) : cwd };
  }
  if (pluginId === "builtin.http") {
    const value = inputObject(input) as unknown as HttpInput;
    return { method: value.method ?? "GET", url: value.url, headers: redactHeaders(value.headers) };
  }
  if (pluginId === "builtin.git") {
    const value = inputObject(input) as unknown as GitInput;
    return { command: ["git", ...(value.args ?? [])], cwd: value.cwd ?? cwd };
  }
  return { pluginId, action, input };
}

export function riskForInvocation(pluginId: string, action: string): "low" | "medium" | "high" {
  if (pluginId === "builtin.shell" || action.includes("delete")) return "high";
  if (pluginId === "builtin.http" || pluginId === "builtin.browser") return "medium";
  return "low";
}
