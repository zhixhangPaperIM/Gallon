import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import type { AgentInvocation, AgentResult, PersonalAgentConfig } from "../types.js";
import { ProcessAgentAdapter } from "../agents/adapters.js";

const execFileAsync = promisify(execFile);
const CODEX_AGENT_SCRIPT = fileURLToPath(new URL("../../tools/codex-agent.mjs", import.meta.url));

export interface CodexModelOption {
  id: string;
  name: string;
}

export interface CodexModelCatalog {
  available: boolean;
  models: CodexModelOption[];
}

export interface MagpieModelOption extends CodexModelOption {
  supplier: string;
}

export interface MagpieModelCatalog {
  available: boolean;
  models: MagpieModelOption[];
}

export function codexCliPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_CLI_PATH || (process.platform === "win32" ? "codex.exe" : "codex");
}

export function codexCliEnvironment(
  cliPath = codexCliPath(),
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {
    CODEX_HOME: env.CODEX_HOME || path.join(env.USERPROFILE || env.HOME || process.env.USERPROFILE || process.env.HOME || process.cwd(), ".codex"),
    CODEX_CLI_PATH: cliPath,
  };
  for (const key of [
    "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOME",
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
    "http_proxy", "https_proxy", "all_proxy", "no_proxy",
  ]) {
    if (env[key] !== undefined) result[key] = env[key];
  }
  return result;
}

export function parseCodexModelCatalog(raw: string): CodexModelOption[] {
  const payload = JSON.parse(raw) as unknown;
  const items = Array.isArray(payload)
    ? payload
    : payload && typeof payload === "object" && Array.isArray((payload as Record<string, unknown>).models)
      ? (payload as { models: unknown[] }).models
      : [];
  const models = new Map<string, CodexModelOption>();
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const value = item as Record<string, unknown>;
    const id = typeof value.slug === "string" ? value.slug
      : typeof value.id === "string" ? value.id : "";
    if (!id || id.length > 160 || id.includes("..") || !/^[a-zA-Z0-9_.:/-]+$/.test(id)) continue;
    const name = typeof value.display_name === "string" ? value.display_name
      : typeof value.name === "string" ? value.name : id;
    models.set(id, { id, name: name.slice(0, 160) });
  }
  return [...models.values()];
}

export async function listCodexCliModels(cliPath = codexCliPath()): Promise<CodexModelCatalog> {
  try {
    const { stdout } = await execFileAsync(cliPath, ["debug", "models"], {
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
      timeout: 10_000,
      windowsHide: true,
    });
    return { available: true, models: parseCodexModelCatalog(stdout) };
  } catch {
    return { available: false, models: [] };
  }
}

export async function validateCodexModel(value: unknown, listModels: () => Promise<CodexModelCatalog> = listCodexCliModels) {
  if (typeof value !== "string") throw new Error("Invalid Codex model");
  const model = value.trim();
  if (model) {
    const catalog = await listModels();
    if (!catalog.available || !catalog.models.some(item => item.id === model)) {
      throw new Error("Select a model from the connected Codex++ catalog");
    }
  }
  return model;
}

function localMagpieBaseUrl(value = process.env.PERSONAL_AGENT_MAGPIE_BASE_URL): string {
  const url = new URL(value || "http://127.0.0.1:3425/v1");
  if (!["127.0.0.1", "localhost", "::1"].includes(url.hostname)
    || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Magpie must use a local HTTP(S) gateway URL");
  }
  return url.href.replace(/\/$/, "");
}

export async function listMagpieModels(baseUrl?: string, apiKey = process.env.MAGPIE_GATEWAY_KEY): Promise<MagpieModelCatalog> {
  try {
    const url = localMagpieBaseUrl(baseUrl);
    const response = await fetch(`${url}/models`, {
      headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(5_000),
      redirect: "error",
    });
    if (!response.ok) return { available: false, models: [] };
    const payload = await response.json() as unknown;
    const values = payload && typeof payload === "object"
      ? (payload as { data?: unknown; models?: unknown }).data ?? (payload as { models?: unknown }).models
      : undefined;
    if (!Array.isArray(values)) return { available: false, models: [] };
    const models = new Map<string, MagpieModelOption>();
    const knownSuppliers: Record<string, string> = {
      "token-harbor": "Token Harbor",
      "trae-cn": "Trae CN",
      raccoon: "商汤小浣熊",
      workbuddy: "WorkBuddy",
      qwenwork: "QwenWork",
      codex: "ChatGPT",
    };
    for (const item of values) {
      if (!item || typeof item !== "object") continue;
      const value = item as Record<string, unknown>;
      const id = typeof value.id === "string" ? value.id : "";
      if (!id || id.length > 200 || id.includes("..") || !/^[a-zA-Z0-9_.:/-]+$/.test(id)) continue;
      const name = typeof value.display_name === "string" ? value.display_name
        : typeof value.name === "string" ? value.name : id;
      const label = typeof value.magpie_label === "string" ? value.magpie_label : "";
      const labelSupplier = label.includes("·") ? label.split("·").at(-1)?.trim() : "";
      const ownedBy = typeof value.owned_by === "string" ? value.owned_by : "";
      const namespace = id.includes("/") ? id.split("/", 1)[0] : "";
      const supplier = labelSupplier && !/routing group/i.test(labelSupplier)
        ? labelSupplier
        : namespace === "group" ? "路由组"
          : knownSuppliers[namespace] ?? knownSuppliers[ownedBy]
            ?? (namespace === "auto" ? "自动路由" : ownedBy || "Magpie");
      models.set(id, { id, name: name.slice(0, 160), supplier: supplier.slice(0, 80) });
    }
    return { available: models.size > 0, models: [...models.values()] };
  } catch {
    return { available: false, models: [] };
  }
}

export interface ModelProvider {
  readonly id: string;
  chat(invocation: AgentInvocation, signal?: AbortSignal): Promise<AgentResult>;
  stream(
    invocation: AgentInvocation,
    signal?: AbortSignal,
  ): AsyncGenerator<Record<string, unknown>, void, unknown>;
}

export interface CompatibleProviderRoute {
  id: string;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  apiKeyOptional?: boolean;
}

export class OpenAICompatibleProvider implements ModelProvider {
  readonly id: string;

  constructor(
    private readonly config: PersonalAgentConfig,
    private readonly route?: CompatibleProviderRoute,
  ) {
    this.id = route?.id ?? "openai-compatible";
  }

  async chat(invocation: AgentInvocation, signal?: AbortSignal): Promise<AgentResult> {
    const baseUrl = this.route?.baseUrl ?? this.config.modelBaseUrl;
    const model = this.route?.model ?? this.config.modelName;
    const apiKey = this.route?.apiKey ?? this.config.modelApiKey;
    if (!baseUrl || !model || (!apiKey && !this.route?.apiKeyOptional)) {
      return {
        status: "failed",
        error: "Model is not configured. Set PERSONAL_AGENT_MODEL_BASE_URL, PERSONAL_AGENT_MODEL and PERSONAL_AGENT_API_KEY.",
      };
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.modelTimeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const response = await fetch(
        `${baseUrl.replace(/\/$/, "")}/chat/completions`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
          },
          body: JSON.stringify({
            model,
            messages: [
              {
                role: "system",
                content: typeof invocation.context?.systemPrompt === "string"
                  ? invocation.context.systemPrompt
                  : "You are the planner for a personal local Agent. Return concise, actionable results.",
              },
              { role: "user", content: invocation.instruction },
              ...(Array.isArray(invocation.context?.messages)
                ? invocation.context.messages as Array<Record<string, unknown>> : []),
            ],
            tools: invocation.tools,
            ...(invocation.tools?.length ? { tool_choice: "auto" } : {}),
            temperature: 0.2,
          }),
          signal: controller.signal,
        },
      );
      const payload = await response.json() as Record<string, unknown>;
      if (!response.ok) {
        return {
          status: "failed",
          error: `Model request failed (${response.status}): ${JSON.stringify(payload).slice(0, 1000)}`,
        };
      }
      const choices = Array.isArray(payload.choices) ? payload.choices : [];
      const first = choices[0] as Record<string, unknown> | undefined;
      const message = first?.message as Record<string, unknown> | undefined;
      return {
        status: "completed",
        result: {
          text: typeof message?.content === "string"
            ? message.content
            : JSON.stringify(payload),
          raw: payload,
        },
        toolCalls: Array.isArray(message?.tool_calls) ? message.tool_calls : undefined,
      };
    } catch (error) {
      return {
        status: signal?.aborted ? "cancelled" : "failed",
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async *stream(
    invocation: AgentInvocation,
    signal?: AbortSignal,
  ): AsyncGenerator<Record<string, unknown>, void, unknown> {
    const baseUrl = this.route?.baseUrl ?? this.config.modelBaseUrl;
    const model = this.route?.model ?? this.config.modelName;
    const apiKey = this.route?.apiKey ?? this.config.modelApiKey;
    if (!baseUrl || !model || (!apiKey && !this.route?.apiKeyOptional)) {
      yield { type: "error", message: "Model is not configured" };
      return;
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.modelTimeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const response = await fetch(
        `${baseUrl.replace(/\/$/, "")}/chat/completions`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
          },
          body: JSON.stringify({
            model,
            messages: [{ role: "user", content: invocation.instruction }],
            tools: invocation.tools,
            stream: true,
          }),
          signal: controller.signal,
        },
      );
      if (!response.ok || !response.body) {
        yield { type: "error", message: `Model stream failed with ${response.status}` };
        return;
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const { done, value } = await reader.read();
        buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (payload === "[DONE]") return;
          try {
            yield JSON.parse(payload) as Record<string, unknown>;
          } catch {
            yield { type: "raw", data: payload };
          }
        }
        if (done) return;
      }
    } catch (error) {
      yield {
        type: signal?.aborted ? "cancelled" : "error",
        message: error instanceof Error ? error.message : String(error),
      };
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
    }
  }
}

export class CodexCliModelProvider implements ModelProvider {
  readonly id = "codex-cli";

  constructor(
    private readonly workspace: string,
    private readonly timeoutMs: number,
    private readonly model?: string,
    private readonly cliPath = codexCliPath(),
    private readonly cliArgs: string[] = [],
  ) {}

  async chat(invocation: AgentInvocation, signal?: AbortSignal): Promise<AgentResult> {
    const adapter = new ProcessAgentAdapter(
      "gallon-conversation",
      process.execPath,
      [CODEX_AGENT_SCRIPT, this.cliPath, ...this.cliArgs],
      this.workspace,
      this.timeoutMs,
      codexCliEnvironment(this.cliPath),
    );
    const agent = invocation.context?.gallonMode === "agent";
    return adapter.invoke({
      ...invocation,
      context: {
        ...invocation.context,
        gallonMode: agent ? "agent" : "conversation",
        sandbox: agent ? invocation.context?.sandbox : "read-only",
        model: this.model,
      },
    }, signal);
  }

  async *stream(invocation: AgentInvocation, signal?: AbortSignal) {
    const result = await this.chat(invocation, signal);
    if (result.status === "completed") {
      const value = result.result as { text?: unknown } | undefined;
      yield { type: "text", text: typeof value?.text === "string" ? value.text : JSON.stringify(value) };
    } else {
      yield { type: result.status, message: result.error ?? "Codex CLI request failed" };
    }
  }
}
