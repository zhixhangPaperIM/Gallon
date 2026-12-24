import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { StateStore } from "../../src/state/store.js";
import { ApprovalService } from "../../src/approval/service.js";

test("approval transitions from pending to approved", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "personal-agent-"));
  try {
    const state = new StateStore(path.join(dir, "state.json"));
    await state.load();
    const service = new ApprovalService(state);
    const request = await service.request(
      "task_1",
      "builtin.shell",
      "shell.run",
      { command: ["node", "--version"] },
      "high",
    );
    assert.equal(request.status, "pending");
    const approved = await service.approve(request.id);
    assert.equal(approved.status, "approved");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
