import assert from "node:assert/strict";
import { test } from "node:test";
import { createBuiltPlugin, EditorState } from "./built-plugin.ts";

test("loads and unloads on a phone, where Node.js is missing", async () => {
  const required: string[] = [];
  const plugin = createBuiltPlugin(false, (name) => {
    required.push(name);
    throw new Error(`a phone has no ${name}`);
  });
  await plugin.onload();
  assert.equal(plugin.codeIntelService, undefined);
  const state = EditorState.create({ doc: "```cpp\nint x;\n```", extensions: plugin.extensions });
  assert.equal(state.update({ changes: { from: 0, insert: "a" } }).state.doc.lines, 3);
  plugin.onunload();
  assert.deepEqual(required, [], "nothing asked for a module of Node.js");
});
