import type { ApprovalMode, PluginDescriptor, PluginKind } from "../types.js";

const kinds = new Set<PluginKind>(["tool", "skill", "agent", "connector"]);
const approvalModes = new Set<ApprovalMode>(["none", "required"]);

export function validatePluginManifest(value: unknown, source?: string): PluginDescriptor {
  if (!value || typeof value !== "object") throw new Error("Plugin manifest must be an object");
  const candidate = value as Record<string, unknown>;
  const requiredStrings = ["id", "version", "displayName", "entry"];
  for (const field of requiredStrings) {
    if (typeof candidate[field] !== "string" || !candidate[field]) {
      throw new Error(`Plugin manifest field '${field}' must be a non-empty string`);
    }
  }
  if (!kinds.has(candidate.kind as PluginKind)) {
    throw new Error(`Unsupported plugin kind: ${String(candidate.kind)}`);
  }
  if (!Array.isArray(candidate.capabilities)
    || candidate.capabilities.some((item) => typeof item !== "string")) {
    throw new Error("Plugin manifest capabilities must be an array of strings");
  }
  const rawApproval = candidate.approval;
  if (!rawApproval || typeof rawApproval !== "object") {
    throw new Error("Plugin manifest approval must be an object");
  }
  const approval: Record<string, ApprovalMode> = {};
  for (const [action, mode] of Object.entries(rawApproval)) {
    if (!approvalModes.has(mode as ApprovalMode)) {
      throw new Error(`Unsupported approval mode for '${action}': ${String(mode)}`);
    }
    approval[action] = mode as ApprovalMode;
  }
  return {
    id: candidate.id as string,
    version: candidate.version as string,
    kind: candidate.kind as PluginKind,
    displayName: candidate.displayName as string,
    description: typeof candidate.description === "string" ? candidate.description : undefined,
    entry: candidate.entry as string,
    capabilities: candidate.capabilities as string[],
    approval,
    inputSchema: candidate.inputSchema && typeof candidate.inputSchema === "object"
      ? candidate.inputSchema as Record<string, unknown>
      : undefined,
    outputSchema: candidate.outputSchema && typeof candidate.outputSchema === "object"
      ? candidate.outputSchema as Record<string, unknown>
      : undefined,
    source,
    metadata: candidate.metadata && typeof candidate.metadata === "object"
      ? candidate.metadata as Record<string, unknown>
      : undefined,
  };
}
