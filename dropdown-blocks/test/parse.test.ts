import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildInsertEmptyEdit,
  buildTurnLineEdit,
  buildUnwrapEdit,
  buildWrapSelectionEdit,
  findDropdownAtLine,
  findDropdowns,
  isLineInsideCodeFence,
  isMarkerLine,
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

test("ignores dropdown markers inside fenced code blocks, blockquote fences, and indented code fences", () => {
  const lines = [
    "*Real*%%dropdown%%",
    "> [!note] Example",
    "> ```markdown",
    "> *Fake*%%dropdown%%",
    "> %%/dropdown%%",
    "> ```",
    "```markdown",
    "    ```",
    "%%/dropdown%%",
    "```",
    "real body",
    "%%/dropdown%%",
  ];
  assert.deepEqual(findDropdowns(lines), [{ openLine: 0, closeLine: 11, titleEndCol: 6, depth: 0 }]);
  assert.equal(isLineInsideCodeFence(lines, 3), true);
  assert.equal(isLineInsideCodeFence(lines, 8), true);
  assert.equal(isLineInsideCodeFence(lines, 10), false);
});

test("supports nested dropdowns and prevents unclosed openers from inflating downstream depths", () => {
  const lines = [
    "%%/dropdown%%",
    "*Unclosed*%%dropdown%%",
    "*Outer*%%dropdown%%",
    "*Inner*%%dropdown%%",
    "Inner body",
    "%%/dropdown%%",
    "Outer tail",
    "%%/dropdown%%",
  ];
  const blocks = findDropdowns(lines);
  assert.deepEqual(blocks, [
    { openLine: 2, closeLine: 7, titleEndCol: 7, depth: 0 },
    { openLine: 3, closeLine: 5, titleEndCol: 7, depth: 1 },
  ]);
  assert.equal(findDropdownAtLine(blocks, 4)?.openLine, 3);
  assert.equal(findDropdownAtLine(blocks, 6)?.openLine, 2);
  assert.equal(findDropdownAtLine(blocks, 1), undefined);
});

test("handles empty titles, trailing spaces after markers, and CRLF lines", () => {
  const lines = ["%%dropdown%%\r", "body\r", "%%/dropdown%%\r", "Title %%dropdown%%   ", "x", "%%/dropdown%%  "];
  assert.deepEqual(findDropdowns(lines), [
    { openLine: 0, closeLine: 2, titleEndCol: 0, depth: 0 },
    { openLine: 3, closeLine: 5, titleEndCol: 6, depth: 0 },
  ]);
  const crlfTurn = buildTurnLineEdit(["Question\r", "after\r"], 0);
  assert(crlfTurn !== undefined);
  assert.deepEqual(crlfTurn.newLines, ["Question%%dropdown%%", "", "%%/dropdown%%"]);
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
  assert(wrapEdit !== undefined);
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

test("expands partial-overlap wrap selections to keep dropdown markers balanced and rejects stray closers or code fences", () => {
  const doc = ["Intro", "*Inner*%%dropdown%%", "b1", "b2", "%%/dropdown%%", "After"];
  const partialFromOutside = buildWrapSelectionEdit(doc, 0, 2);
  assert(partialFromOutside !== undefined);
  const wrappedOutside = applyEdit(doc, partialFromOutside);
  assert.deepEqual(findDropdowns(wrappedOutside), [
    { openLine: 0, closeLine: 5, titleEndCol: 5, depth: 0 },
    { openLine: 1, closeLine: 4, titleEndCol: 7, depth: 1 },
  ]);

  const titleOnly = buildWrapSelectionEdit(doc, 1, 1);
  assert(titleOnly !== undefined);
  const wrappedTitleOnly = applyEdit(doc, titleOnly);
  assert.deepEqual(findDropdowns(wrappedTitleOnly), [
    { openLine: 1, closeLine: 6, titleEndCol: 0, depth: 0 },
    { openLine: 2, closeLine: 5, titleEndCol: 7, depth: 1 },
  ]);

  assert.equal(buildWrapSelectionEdit(["%%/dropdown%%", "After"], 0, 1), undefined);
  assert.equal(buildWrapSelectionEdit(["```", "code", "```"], 1, 1), undefined);
  assert.equal(buildWrapSelectionEdit([], 0, 0), undefined);
});

test("turns a plain question line into a dropdown and refuses markers or code fences", () => {
  const lines = ["*Tell me about a mistake?*", ""];
  const edit = buildTurnLineEdit(lines, 0);
  assert(edit !== undefined);
  assert.deepEqual(applyEdit(lines, edit), ["*Tell me about a mistake?*%%dropdown%%", "", "%%/dropdown%%", ""]);
  assert.equal(edit.cursorLine, 1);
  assert.equal(edit.cursorCh, 0);
  assert.equal(buildTurnLineEdit(["*Already*%%dropdown%%", "x", "%%/dropdown%%"], 0), undefined);
  assert.equal(buildTurnLineEdit(["*Already*%%dropdown%%", "x", "%%/dropdown%%"], 2), undefined);
  assert.equal(buildTurnLineEdit(["```", "inside", "```"], 1), undefined);
  assert.equal(isMarkerLine("%%/dropdown%%"), true);
  assert.equal(isMarkerLine("plain text"), false);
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

test("skips YAML frontmatter, handles tab-indented fences, wraps complete code blocks, and rejects unmatched markers", () => {
  const withFrontmatter = [
    "---",
    "title: Fake%%dropdown%%",
    "note: %%/dropdown%%",
    "---",
    "Real%%dropdown%%",
    "\t```python",
    "\t# Fake%%dropdown%%",
    "\t# %%/dropdown%%",
    "\t```",
    "%%/dropdown%%",
  ];
  assert.deepEqual(findDropdowns(withFrontmatter), [{ openLine: 4, closeLine: 9, titleEndCol: 4, depth: 0 }]);
  assert.equal(buildTurnLineEdit(withFrontmatter, 1), undefined);
  assert.equal(buildWrapSelectionEdit(withFrontmatter, 1, 2), undefined);

  const codeOnly = ["```python", "print(1)", "```"];
  const wrappedCode = buildWrapSelectionEdit(codeOnly, 0, 2);
  assert(wrappedCode !== undefined);
  assert.deepEqual(applyEdit(codeOnly, wrappedCode), ["%%dropdown%%", "```python", "print(1)", "```", "%%/dropdown%%"]);

  const unmatchedOpener = ["Intro", "Unclosed%%dropdown%%", "Tail"];
  assert.equal(buildWrapSelectionEdit(unmatchedOpener, 0, 2), undefined);
});
