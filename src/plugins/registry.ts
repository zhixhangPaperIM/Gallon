import path from "node:path";
import { readdir, readFile } from "node:fs/promises";
import type {
  InvocationContext,
  PluginDescriptor,
  PluginResult,
} from "../types.js";
import { StateStore } from "../state/store.js";
import { validatePluginManifest } from "./manifest.js";
import { BUILTIN_PLUGINS } from "./builtin.js";
import { schemaError } from "./schema.js";

export type PluginRunner = (
  input: unknown,
  context: InvocationContext,
) => Promise<PluginResult>;

function publicDescriptor(plugin: PluginDescriptor): PluginDescriptor {
  const value = plugin as PluginDescriptor & { content?: unknown; skillPath?: unknown };
  const { content: _content, skillPath: _skillPath, ...descriptor } = value;
  return descriptor;
}

export class PluginRegistry {
  private descriptors = new Map<string, PluginDescriptor>();
  private runners = new Map<string, PluginRunner>();

  constructor(
    private readonly pluginPaths: string[],
    private readonly state: StateStore,
  ) {}

  async discover(): Promise<PluginDescriptor[]> {
    this.descriptors.clear();
    for (const plugin of BUILTIN_PLUGINS) this.descriptors.set(plugin.id, plugin);
    for (const root of this.pluginPaths) {
      let entries;
      try {
        entries = await readdir(root, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const manifestPath = path.join(root, entry.name, "plugin.json");
        try {
          const manifest = validatePluginManifest(
            JSON.parse(await readFile(manifestPath, "utf8")),
            manifestPath,
          );
          if (manifest.entry === "builtin" || manifest.id.startsWith("builtin.") || manifest.kind === "skill" || manifest.id.startsWith("skill.")) continue;
          if (!this.descriptors.has(manifest.id)) this.descriptors.set(manifest.id, manifest);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw new Error(`Invalid plugin at ${manifestPath}: ${(error as Error).message}`);
        }
      }
    }
    const enabled = new Set(this.state.getEnabledPlugins());
    return [...this.descriptors.values()].map((plugin) => publicDescriptor({
      ...plugin,
      enabled: plugin.entry === "builtin" || plugin.kind === "skill" || enabled.has(plugin.id),
    }));
  }

  registerRunner(pluginId: string, runner: PluginRunner): void {
    this.runners.set(pluginId, runner);
  }

  registerDescriptor(descriptor: PluginDescriptor): void {
    this.descriptors.set(descriptor.id, descriptor);
  }

  get(pluginId: string): PluginDescriptor | undefined {
    return this.descriptors.get(pluginId);
  }

  list(): PluginDescriptor[] {
    const enabled = new Set(this.state.getEnabledPlugins());
    return [...this.descriptors.values()].map((plugin) => publicDescriptor({
      ...plugin,
      enabled: plugin.entry === "builtin" || plugin.kind === "skill" || enabled.has(plugin.id),
    }));
  }

  async enable(pluginId: string): Promise<void> {
    const plugin = this.descriptors.get(pluginId);
    if (!plugin) throw new Error(`Unknown plugin: ${pluginId}`);
    if (plugin.entry === "builtin") return;
    await this.state.setEnabledPlugins([
      ...this.state.getEnabledPlugins(),
      pluginId,
    ]);
  }

  async disable(pluginId: string): Promise<void> {
    await this.state.setEnabledPlugins(
      this.state.getEnabledPlugins().filter((id) => id !== pluginId),
    );
  }

  approvalMode(pluginId: string, action: string): "none" | "required" {
    return this.descriptors.get(pluginId)?.approval[action] ?? "required";
  }

  async invoke(
    pluginId: string,
    input: unknown,
    context: InvocationContext,
  ): Promise<PluginResult> {
    const plugin = this.descriptors.get(pluginId);
    if (!plugin) return { ok: false, error: `Unknown plugin: ${pluginId}` };
    const enabled = this.state.getEnabledPlugins().includes(pluginId);
    if (plugin.entry !== "builtin" && plugin.kind !== "skill" && !enabled) {
      return { ok: false, error: `Plugin is disabled: ${pluginId}` };
    }
    const action = (input as { action?: unknown } | null)?.action;
    if (typeof action !== "string" || !plugin.capabilities.includes(action)) return {ok:false,error:"Undeclared plugin action"};
    const runner = this.runners.get(pluginId);
    if (!runner) {
      return {
        ok: false,
        error: `Plugin has no runtime runner yet: ${pluginId}`,
      };
    }
    if (plugin.inputSchema) {
      const error = schemaError(input, plugin.inputSchema);
      if (error) return { ok: false, error: `Input schema validation failed: ${error}` };
    }
    const result = await runner(input, context);
    if (result.ok && plugin.outputSchema) {
      const error = schemaError(result.data, plugin.outputSchema);
      if (error) return { ok: false, error: `Output schema validation failed: ${error}` };
    }
    return result;
  }
}
