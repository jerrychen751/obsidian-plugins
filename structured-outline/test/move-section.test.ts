import assert from "node:assert/strict";
import { test } from "node:test";
import { moveSection, type DropPlace } from "../src/move-section.ts";

const note = `intro

# A
a

## A1
a1

## A2
a2

# B
b

### B1
b1
`;

function move(text: string, from: string, to: string, place: DropPlace): string | null {
  const headings = [...text.matchAll(/^(#+) (.*)$/gm)].map((match) => ({ level: match[1]!.length, title: match[2]!, start: match.index }));
  const indexOf = (title: string): number => headings.findIndex((heading) => heading.title === title);
  return moveSection(text, headings, indexOf(from), indexOf(to), place);
}

test("a section moves with everything under it", () => {
  const swapped = "intro\n\n# B\nb\n\n### B1\nb1\n\n# A\na\n\n## A1\na1\n\n## A2\na2\n";
  assert.equal(move(note, "A", "B", "after"), swapped);
  assert.equal(move(note, "B", "A", "before"), swapped);
});

test("siblings trade places", () => {
  const swapped = note.replace("## A1\na1\n\n## A2\na2", "## A2\na2\n\n## A1\na1");
  assert.equal(move(note, "A2", "A1", "before"), swapped);
  assert.equal(move(note, "A1", "A2", "after"), swapped);
});

test("a section takes the level of its new place", () => {
  assert.equal(move(note, "B", "A1", "inside"), "intro\n\n# A\na\n\n## A1\na1\n\n### B\nb\n\n##### B1\nb1\n\n## A2\na2\n");
  assert.equal(move(note, "A1", "A", "before"), "intro\n\n# A1\na1\n\n# A\na\n\n## A2\na2\n\n# B\nb\n\n### B1\nb1\n");
});

test("a note without a last newline keeps its headings on lines of their own", () => {
  assert.equal(move("# A\na\n# B\nb", "B", "A", "before"), "# B\nb\n# A\na");
  assert.equal(move("# A\na\n# B\nb", "A", "B", "after"), "# B\nb\n# A\na");
  assert.equal(move("# A\n# B", "A", "B", "inside"), "# B\n## A");
});

test("dropping a section where it already is changes nothing", () => {
  assert.equal(move(note, "A1", "A2", "before"), note);
  assert.equal(move(note, "B", "A", "after"), note);
  assert.equal(move("# A\na\n\n## A1\na1\n", "A1", "A", "inside"), "# A\na\n\n## A1\na1\n");
});

test("impossible moves are refused", () => {
  assert.equal(move(note, "A", "A1", "after"), null);
  assert.equal(move(note, "A", "A", "inside"), null);
  assert.equal(move("# A\n##### B\n###### C\n", "A", "C", "before"), null);
  assert.equal(move("# A\n## B\n###### C\n", "A", "C", "after"), null);
  assert.equal(move("###### A\n###### B\n", "B", "A", "inside"), null);
});

test("every move keeps every line of the note", () => {
  const titles = ["A", "A1", "A2", "B", "B1"];
  const lines = (text: string): string[] => text.split("\n").map((line) => line.replace(/^#+/, "#")).filter(Boolean).sort();
  for (const from of titles) {
    for (const to of titles) {
      for (const place of ["before", "after", "inside"] as const) {
        const moved = move(note, from, to, place);
        if (moved !== null) assert.deepEqual(lines(moved), lines(note), `${from} ${place} ${to}`);
      }
    }
  }
});
