import path from "node:path";
import { readdir, readFile } from "node:fs/promises";
import type { PluginDescriptor } from "../types.js";

export interface SkillDescriptor extends PluginDescriptor {
  kind: "skill";
  skillPath: string;
  content: string;
}

function parseFrontmatter(content: string): {
  name?: string;
  description?: string;
  metadata: Record<string, unknown>;
} {
  const match = content.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?/);
  if (!match) return { metadata: {} };
  const metadata: Record<string, unknown> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const separator = line.indexOf(":");
    if (separator < 0) continue;
    const key = line.slice(0, separator).trim();
    const raw = line.slice(separator + 1).trim();
    if (!key) continue;
    metadata[key] = raw.replace(/^['"]|['"]$/g, "");
  }
  return {
    name: typeof metadata.name === "string" ? metadata.name : undefined,
    description: typeof metadata.description === "string"
      ? metadata.description
      : undefined,
    metadata,
  };
}

export class SkillLoader {
  constructor(
    private readonly root: string,
    private readonly allowlist: string[],
  ) {}

  async discover(): Promise<SkillDescriptor[]> {
    let entries;
    try {
      entries = await readdir(this.root, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const allowed = new Set(this.allowlist);
    const skills: SkillDescriptor[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !allowed.has(entry.name)) continue;
      const skillPath = path.join(this.root, entry.name, "SKILL.md");
      try {
        const content = await readFile(skillPath, "utf8");
        const frontmatter = parseFrontmatter(content);
        const name = frontmatter.name ?? entry.name;
        skills.push({
          id: `skill.${name}`,
          version: "external",
          kind: "skill",
          displayName: name,
          description: frontmatter.description,
          entry: skillPath,
          capabilities: [`skill.${name}`],
          approval: {},
          source: skillPath,
          enabled: true,
          metadata: frontmatter.metadata,
          skillPath,
          content,
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return skills.sort((a, b) => a.displayName.localeCompare(b.displayName));
  }
}
