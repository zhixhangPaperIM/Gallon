import test from "node:test";
import assert from "node:assert/strict";
import { validatePluginManifest } from "../../src/plugins/manifest.js";

test("validates a plugin manifest", () => {
  const plugin = validatePluginManifest({
    id: "example.echo",
    version: "0.1.0",
    kind: "tool",
    displayName: "Echo",
    entry: "external",
    capabilities: ["echo"],
    approval: { echo: "none" },
  });
  assert.equal(plugin.id, "example.echo");
  assert.equal(plugin.approval.echo, "none");
});

test("rejects an invalid plugin kind", () => {
  assert.throws(() => validatePluginManifest({
    id: "bad",
    version: "0.1.0",
    kind: "unknown",
    displayName: "Bad",
    entry: "external",
    capabilities: [],
    approval: {},
  }));
});
