import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { createWorkspaceProject, getWorkspaceStatus, selectWorkspace } from "../../src/workspace.js";

test("workspace selection persists and creating a project selects it", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "gallon-workspace-"));
  const home = path.join(root, "app-data");
  const parent = path.join(root, "projects");
  try {
    await mkdir(parent);
    const selected = await selectWorkspace(home, parent);
    assert.equal(selected, path.resolve(parent));
    assert.equal((await getWorkspaceStatus(home, root)).selected, path.resolve(parent));

    const project = await createWorkspaceProject(home, parent, "demo-agent");
    assert.equal(project, path.join(parent, "demo-agent"));
    assert.equal((await stat(project)).isDirectory(), true);
    assert.equal((await getWorkspaceStatus(home, root)).selected, path.resolve(project));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("workspace project names cannot escape the selected parent", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "gallon-workspace-name-"));
  try {
    await assert.rejects(
      () => createWorkspaceProject(path.join(root, "home"), root, ".."),
      /valid project folder name/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
