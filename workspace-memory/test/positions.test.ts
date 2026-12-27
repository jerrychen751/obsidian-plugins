import assert from "node:assert/strict";
import { test } from "node:test";
import { isValidWorkspaceName, makePositionKey, parsePositionKey, rewriteKeys, sanitizePositions, type Positions } from "../src/positions.ts";

function getPositions(): Positions {
  return {
    [makePositionKey("cs", "a/Notes.md", 1)]: { line: 1 },
    [makePositionKey("cs", "a/Notes.md", 2)]: { line: 2 },
    [makePositionKey("std::vector", "a/Notes.md", 1)]: { line: 3 },
    [makePositionKey("std", "b.pdf", 1)]: { top: 4 },
  };
}

test("a moved note keeps its positions in every workspace, including :: in workspace names or file paths", () => {
  const positions: Positions = {
    ...getPositions(),
    [makePositionKey("cs", "notes/std::map.md", 1)]: { line: 9 },
  };
  assert.equal(rewriteKeys(positions, (name, path) => [name, path === "a/Notes.md" ? "c/New.md" : path]), true);
  assert.deepEqual(positions, {
    [makePositionKey("cs", "c/New.md", 1)]: { line: 1 },
    [makePositionKey("cs", "c/New.md", 2)]: { line: 2 },
    [makePositionKey("std::vector", "c/New.md", 1)]: { line: 3 },
    [makePositionKey("std", "b.pdf", 1)]: { top: 4 },
    [makePositionKey("cs", "notes/std::map.md", 1)]: { line: 9 },
  });
});

test("a renamed workspace takes only its own positions along", () => {
  const positions = getPositions();
  assert.equal(rewriteKeys(positions, (name, path) => [name === "std" ? "stl" : name, path]), true);
  assert.deepEqual(positions, {
    [makePositionKey("cs", "a/Notes.md", 1)]: { line: 1 },
    [makePositionKey("cs", "a/Notes.md", 2)]: { line: 2 },
    [makePositionKey("std::vector", "a/Notes.md", 1)]: { line: 3 },
    [makePositionKey("stl", "b.pdf", 1)]: { top: 4 },
  });
});

test("a deleted workspace loses only its own positions", () => {
  const positions = getPositions();
  assert.equal(rewriteKeys(positions, (name, path) => (name === "std" ? null : [name, path])), true);
  assert.deepEqual(Object.keys(positions), [
    makePositionKey("cs", "a/Notes.md", 1),
    makePositionKey("cs", "a/Notes.md", 2),
    makePositionKey("std::vector", "a/Notes.md", 1),
  ]);
});

test("nothing changes when no key does", () => {
  const positions = getPositions();
  assert.equal(rewriteKeys(positions, (name, path) => [name, path]), false);
  assert.deepEqual(positions, getPositions());
});

test("migrates legacy keys, rejects prototype names, caps ephemeral state, and prunes orphaned workspaces", () => {
  assert.equal(isValidWorkspaceName(""), false);
  assert.equal(isValidWorkspaceName("__proto__"), false);
  assert.equal(isValidWorkspaceName("constructor"), false);
  assert.equal(isValidWorkspaceName("prototype"), false);
  assert.equal(isValidWorkspaceName("School"), true);

  const legacy = {
    "cs::a/Notes.md::1": { line: 10 },
    "std::vector::a/Notes.md::2": { line: 20 },
    "orphan::old.md::1": { line: 5 },
    "__proto__::evil.md::1": { line: 1 },
    [makePositionKey("cs", "huge.canvas", 1)]: { e: { blob: "x".repeat(20_000) } },
    "bad-key": { line: 3 },
  };
  const { positions, migrated } = sanitizePositions(legacy, new Set(["cs", "std::vector"]));
  assert.equal(migrated, true);
  assert.equal(Object.getPrototypeOf(positions), null);
  assert.deepEqual(Object.entries(positions), [
    [makePositionKey("cs", "a/Notes.md", 1), { line: 10 }],
    [makePositionKey("std::vector", "a/Notes.md", 2), { line: 20 }],
  ]);
  assert.deepEqual(parsePositionKey(makePositionKey("a::b", "c::d.md", 2)), ["a::b", "c::d.md", 2]);
});
