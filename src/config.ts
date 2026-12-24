import os from "node:os";
import path from "node:path";
import { mkdir } from "node:fs/promises";
import type { PersonalAgentConfig } from "./types.js";

export const DEFAULT_SKILL_ALLOWLIST = [
  "dsh-autodl-draw-codex",
  "playwright",
  "transcribe",
  "speech",
  "imagegen",
  "verification-first-delivery",
  "skill-workflow-orchestrator",
];

function envNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveAppHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.PERSONAL_AGENT_HOME
    ?? path.join(env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming"), "personal-agent");
}

export function loadConfig(
  cwd = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
  workspaceOverride?: string,
): PersonalAgentConfig {
  const homeDir = resolveAppHome(env);
  const workspace = workspaceOverride ? path.resolve(workspaceOverride) : path.resolve(cwd);
  const projectPluginPath = path.join(workspace, ".personal-agent", "plugins");
  const userPluginPath = path.join(homeDir, "plugins");
  const explicitPluginPaths = (env.PERSONAL_AGENT_PLUGIN_PATHS ?? "")
    .split(path.delimiter)
    .map((value) => value.trim())
    .filter(Boolean);

  return {
    homeDir,
    workspace,
    host: env.PERSONAL_AGENT_HOST ?? "127.0.0.1",
    port: envNumber(env.PERSONAL_AGENT_PORT, 37421),
    modelBaseUrl: env.PERSONAL_AGENT_MODEL_BASE_URL,
    modelName: env.PERSONAL_AGENT_MODEL,
    modelApiKey: env.PERSONAL_AGENT_API_KEY,
    magpieBaseUrl: env.PERSONAL_AGENT_MAGPIE_BASE_URL ?? "http://127.0.0.1:3425/v1",
    magpieApiKey: env.MAGPIE_GATEWAY_KEY ?? env.PERSONAL_AGENT_MAGPIE_API_KEY,
    modelTimeoutMs: envNumber(env.PERSONAL_AGENT_MODEL_TIMEOUT_MS, 120_000),
    pluginPaths: [
      projectPluginPath,
      userPluginPath,
      ...explicitPluginPaths,
    ],
    skillRoot: env.PERSONAL_AGENT_SKILL_ROOT
      ?? path.join(os.homedir(), ".codex", "skills"),
    skillAllowlist: (env.PERSONAL_AGENT_SKILL_ALLOWLIST ?? DEFAULT_SKILL_ALLOWLIST.join(","))
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
  };
}

export async function ensureHome(config: PersonalAgentConfig): Promise<void> {
  await mkdir(config.homeDir, { recursive: true });
  await mkdir(path.join(config.homeDir, "plugins"), { recursive: true });
  await mkdir(config.workspace, { recursive: true });
}
