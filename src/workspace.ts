import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface WorkspaceStatus {
  active: string;
  selected: string;
  restartRequired: boolean;
}

export function workspacePreferencePath(homeDir: string): string {
  return path.join(homeDir, "workspace.json");
}

export async function resolveWorkspace(
  homeDir: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): Promise<string> {
  const explicit = env.PERSONAL_AGENT_WORKSPACE?.trim();
  if (explicit) return path.resolve(explicit);
  const saved = await readWorkspacePreference(homeDir);
  if (saved) {
    try {
      return await existingDirectory(saved);
    } catch {
      // A moved or deleted project falls back to the standard Gallon workspace.
    }
  }
  return process.platform === "win32" ? path.join(path.parse(os.homedir()).root, "Gallon", "workspace") : path.resolve(cwd);
}

async function existingDirectory(candidate: string): Promise<string> {
  if (!candidate.trim()) throw new Error("Workspace path is required");
  const resolved = await realpath(path.resolve(candidate));
  if (!(await stat(resolved)).isDirectory()) throw new Error("Workspace path must be a directory");
  return resolved;
}

export async function readWorkspacePreference(homeDir: string): Promise<string | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(workspacePreferencePath(homeDir), "utf8"));
    if (!parsed || typeof parsed !== "object" || typeof (parsed as { workspace?: unknown }).workspace !== "string") {
      throw new Error("Invalid workspace preference");
    }
    return (parsed as { workspace: string }).workspace;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function selectWorkspace(homeDir: string, candidate: string): Promise<string> {
  const selected = await existingDirectory(candidate);
  await mkdir(homeDir, { recursive: true });
  await writeFile(workspacePreferencePath(homeDir), JSON.stringify({ workspace: selected }, null, 2) + "\n", "utf8");
  return selected;
}

export async function pickWorkspaceDirectory(initialPath?: string): Promise<string | undefined> {
  if (process.platform !== "win32") throw new Error("Native folder picker is only available on Windows");
  const initial = (initialPath && path.isAbsolute(initialPath) ? initialPath : path.parse(os.homedir()).root)
    .replace(/'/g, "''");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Windows.Forms",
    "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog",
    "$dialog.Description = '选择 Gallon 工作区文件夹'",
    "$dialog.ShowNewFolderButton = $true",
    `$dialog.SelectedPath = '${initial}'`,
    "if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Write($dialog.SelectedPath) }",
  ].join("; ");
  const result = await execFileAsync("powershell.exe", ["-NoProfile", "-STA", "-Command", script], {
    windowsHide: false,
    maxBuffer: 32 * 1024,
  });
  const selected = result.stdout.trim();
  return selected ? await existingDirectory(selected) : undefined;
}

function validateProjectName(name: string): string {
  const value = name.trim();
  if (!value || value === "." || value === ".." || /[<>:"/\\|?*\u0000-\u001f]/.test(value)
    || /[. ]$/.test(value) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(value)) {
    throw new Error("Enter a valid project folder name");
  }
  return value;
}

export async function createWorkspaceProject(
  homeDir: string,
  parentCandidate: string,
  requestedName: string,
): Promise<string> {
  const parent = await existingDirectory(parentCandidate);
  const name = validateProjectName(requestedName);
  const projectPath = path.resolve(parent, name);
  if (path.dirname(projectPath) !== parent) throw new Error("Project must be created directly inside the selected folder");
  await mkdir(projectPath);
  return selectWorkspace(homeDir, projectPath);
}

export async function getWorkspaceStatus(homeDir: string, active: string): Promise<WorkspaceStatus> {
  const selected = await readWorkspacePreference(homeDir) ?? active;
  const normalizedActive = path.resolve(active);
  const normalizedSelected = path.resolve(selected);
  const same = process.platform === "win32"
    ? normalizedActive.toLowerCase() === normalizedSelected.toLowerCase()
    : normalizedActive === normalizedSelected;
  return { active: normalizedActive, selected: normalizedSelected, restartRequired: !same };
}
