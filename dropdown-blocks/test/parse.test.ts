import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildInsertEmptyEdit,
  buildTurnLineEdit,
  buildUnwrapEdit,
  buildWrapSelectionEdit,
  findDropdownAtLine,
  findDropdowns,
} from "../src/parse.ts";

function applyEdit(lines: string[], edit: { fromLine: number; toLine: number; newLines: string[] }): string[] {
  return [...lines.slice(0, edit.fromLine), ...edit.newLines, ...lines.slice(edit.toLine + 1)];
}

test("finds basic and consecutive dropdown blocks", () => {
  const lines = [
    "*Question 1?*%%dropdown%%",
    "#Tag1",
    "**Context:** Details.",
    "%%/dropdown%%",
    "",
    "*Question 2?*%%dropdown%%",
    "More notes.",
    "%%/dropdown%%",
  ];
  assert.deepEqual(findDropdowns(lines), [
    { openLine: 0, closeLine: 3, titleEndCol: 13, depth: 0 },
    { openLine: 5, closeLine: 7, titleEndCol: 13, depth: 0 },
  ]);
});

test("ignores dropdown markers inside fenced code blocks", () => {
  const lines = [
    "*Story*%%dropdown%%",
    "```markdown",
    "Fake %%dropdown%%",
    "%%/dropdown%%",
    "```",
    "~~~",
    "%%/dropdown%%",
    "~~~",
    "%%/dropdown%%",
  ];
  assert.deepEqual(findDropdowns(lines), [{ openLine: 0, closeLine: 8, titleEndCol: 7, depth: 0 }]);
});

test("supports nested dropdowns and ignores stray or unclosed markers", () => {
  const lines = [
    "%%/dropdown%%",
    "*Outer*%%dropdown%%",
    "*Inner*%%dropdown%%",
    "Inner body",
    "%%/dropdown%%",
    "Outer tail",
    "%%/dropdown%%",
    "*Unclosed*%%dropdown%%",
    "Still plain text",
  ];
  const blocks = findDropdowns(lines);
  assert.deepEqual(blocks, [
    { openLine: 1, closeLine: 6, titleEndCol: 7, depth: 0 },
    { openLine: 2, closeLine: 4, titleEndCol: 7, depth: 1 },
  ]);
  assert.equal(findDropdownAtLine(blocks, 3)?.openLine, 2);
  assert.equal(findDropdownAtLine(blocks, 5)?.openLine, 1);
  assert.equal(findDropdownAtLine(blocks, 8), undefined);
});

test("handles empty titles and preserves typed trailing spaces before marker", () => {
  const lines = ["%%dropdown%%", "body", "%%/dropdown%%", "Title %%dropdown%%", "x", "%%/dropdown%%"];
  assert.deepEqual(findDropdowns(lines), [
    { openLine: 0, closeLine: 2, titleEndCol: 0, depth: 0 },
    { openLine: 3, closeLine: 5, titleEndCol: 6, depth: 0 },
  ]);
});

test("wraps a multi-line story and unwraps back to the exact original lines", () => {
  const original = [
    "###### Conflict",
    "*Disagreed with manager?*",
    "#DisagreeAndCommit",
    "**Context:** Story text.",
    "",
    "```",
    "[UI] -> [API]",
    "   ",
    "note",
    "```",
    "",
    "*Next question?*",
  ];
  const wrapEdit = buildWrapSelectionEdit(original, 1, 10);
  const wrapped = applyEdit(original, wrapEdit);
  assert.equal(wrapped[1], "*Disagreed with manager?*%%dropdown%%");
  assert.equal(wrapped[10], "%%/dropdown%%");
  assert.equal(wrapped[11], "");
  assert.equal(wrapped[12], "*Next question?*");

  const blocks = findDropdowns(wrapped);
  assert.equal(blocks.length, 1);
  const unwrapped = applyEdit(wrapped, buildUnwrapEdit(wrapped, blocks[0]!));
  assert.deepEqual(unwrapped, original);
});

test("turns a single plain question line into an open dropdown ready to type in", () => {
  const lines = ["*Tell me about a mistake?*", ""];
  const edit = buildTurnLineEdit(lines, 0);
  assert(edit !== undefined);
  assert.deepEqual(applyEdit(lines, edit), ["*Tell me about a mistake?*%%dropdown%%", "", "%%/dropdown%%", ""]);
  assert.equal(edit.cursorLine, 1);
  assert.equal(edit.cursorCh, 0);
  assert.equal(buildTurnLineEdit(["*Already*%%dropdown%%", "x", "%%/dropdown%%"], 0), undefined);
});

test("wrapping an existing dropdown nests it cleanly instead of adding an unmatched closer", () => {
  const existing = ["*Inner*%%dropdown%%", "body", "%%/dropdown%%"];
  const wrapped = applyEdit(existing, buildWrapSelectionEdit(existing, 0, 2));
  assert.deepEqual(wrapped, ["%%dropdown%%", "*Inner*%%dropdown%%", "body", "%%/dropdown%%", "%%/dropdown%%"]);
  assert.deepEqual(findDropdowns(wrapped), [
    { openLine: 0, closeLine: 4, titleEndCol: 0, depth: 0 },
    { openLine: 1, closeLine: 3, titleEndCol: 7, depth: 1 },
  ]);
});

test("overflow nesting beyond depth cap does not mispair enclosing dropdowns", () => {
  const opens = Array.from({ length: 18 }, (_, i) => `L${i}%%dropdown%%`);
  const closes = Array.from({ length: 18 }, () => "%%/dropdown%%");
  const blocks = findDropdowns([...opens, "deep", ...closes]);
  assert.equal(blocks.length, 16);
  assert.equal(blocks[0]?.openLine, 0);
  assert.equal(blocks[0]?.closeLine, 36);
  assert.equal(blocks[15]?.openLine, 15);
  assert.equal(blocks[15]?.closeLine, 21);
});

test("inserts an empty dropdown on a blank line or below a populated line", () => {
  const onBlank = buildInsertEmptyEdit(["", "after"], 0);
  assert.deepEqual(applyEdit(["", "after"], onBlank), ["%%dropdown%%", "", "%%/dropdown%%", "after"]);
  assert.equal(onBlank.cursorLine, 0);

  const belowText = buildInsertEmptyEdit(["before", "after"], 0);
  assert.deepEqual(applyEdit(["before", "after"], belowText), ["before", "%%dropdown%%", "", "%%/dropdown%%", "after"]);
  assert.equal(belowText.cursorLine, 1);
});
