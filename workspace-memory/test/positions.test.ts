import assert from "node:assert/strict";
import { test } from "node:test";
import { rewriteKeys, type Positions } from "../src/positions.ts";

function getPositions(): Positions {
  return { "cs::a/Notes.md::1": { line: 1 }, "cs::a/Notes.md::2": { line: 2 }, "std::vector::a/Notes.md::1": { line: 3 }, "std::b.pdf::1": { top: 4 } };
}

test("a moved note keeps its positions in every workspace, one with :: in its name included", () => {
  const positions = getPositions();
  assert.equal(rewriteKeys(positions, (name, path) => [name, path === "a/Notes.md" ? "c/New.md" : path]), true);
  assert.deepEqual(positions, { "cs::c/New.md::1": { line: 1 }, "cs::c/New.md::2": { line: 2 }, "std::vector::c/New.md::1": { line: 3 }, "std::b.pdf::1": { top: 4 } });
});

test("a renamed workspace takes only its own positions along", () => {
  const positions = getPositions();
  assert.equal(rewriteKeys(positions, (name, path) => [name === "std" ? "stl" : name, path]), true);
  assert.deepEqual(positions, { "cs::a/Notes.md::1": { line: 1 }, "cs::a/Notes.md::2": { line: 2 }, "std::vector::a/Notes.md::1": { line: 3 }, "stl::b.pdf::1": { top: 4 } });
});

test("a deleted workspace loses only its own positions", () => {
  const positions = getPositions();
  assert.equal(rewriteKeys(positions, (name, path) => (name === "std" ? null : [name, path])), true);
  assert.deepEqual(Object.keys(positions), ["cs::a/Notes.md::1", "cs::a/Notes.md::2", "std::vector::a/Notes.md::1"]);
});

test("nothing changes when no key does", () => {
  const positions = getPositions();
  assert.equal(rewriteKeys(positions, (name, path) => [name, path]), false);
  assert.deepEqual(positions, getPositions());
});
