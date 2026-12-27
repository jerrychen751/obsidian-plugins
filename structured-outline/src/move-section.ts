export type DropPlace = "before" | "after" | "inside";

// A heading of the note, with the offset in the text where its line starts.
export interface HeadingSpot {
  level: number;
  start: number;
}

function findSectionEnd(text: string, headings: HeadingSpot[], index: number): number {
  const level = headings[index]!.level;
  return headings.slice(index + 1).find((heading) => heading.level <= level)?.start ?? text.length;
}

// Splits off the newlines at the end, because they belong to the place in the note and not to the section.
function splitEnding(text: string): [body: string, ending: string] {
  const body = text.replace(/(?:\r?\n)+$/, "");
  return [body, text.slice(body.length)];
}

function matchAtxHeadingPrefix(text: string, start: number): { lead: string; hashes: string } | null {
  const match = /^( {0,3})(#{1,6})(?=[ \t]|$|\r|\n)/.exec(text.slice(start, start + 12));
  if (!match || !match[2]) return null;
  return { lead: match[1] ?? "", hashes: match[2] };
}

// Moves the section of headings[from], with everything under it, next to or into the section of headings[to].
// It takes the level of its new place, and the headings inside it shift by the same amount.
// A move out of bounds, into itself, outside levels 1..6, or re-leveling a Setext heading returns null.
export function moveSection(text: string, headings: HeadingSpot[], from: number, to: number, place: DropPlace): string | null {
  if (from < 0 || from >= headings.length || to < 0 || to >= headings.length) return null;
  const start = headings[from]!.start;
  const end = findSectionEnd(text, headings, from);
  const target = headings[to]!;
  if (target.start >= start && target.start < end) return null;

  const shift = target.level + (place === "inside" ? 1 : 0) - headings[from]!.level;
  const inner = headings.filter((heading) => heading.start >= start && heading.start < end);
  if (inner.some((heading) => heading.level + shift < 1 || heading.level + shift > 6)) return null;

  let section = "";
  let copied = start;
  for (const heading of inner) {
    section += text.slice(copied, heading.start);
    copied = heading.start;
    const atx = matchAtxHeadingPrefix(text, heading.start);
    if (!atx) {
      // Setext headings (underlined with === or ---) cannot be shifted to arbitrary levels safely.
      if (shift !== 0) return null;
      continue;
    }
    section += atx.lead + "#".repeat(heading.level + shift);
    copied += atx.lead.length + atx.hashes.length;
  }
  section += text.slice(copied, end);

  const dropAt = place === "before" ? target.start : findSectionEnd(text, headings, to);
  const before = text.slice(0, Math.min(start, dropAt));
  let between = dropAt > start ? text.slice(end, dropAt) : text.slice(dropAt, start);
  const after = text.slice(Math.max(end, dropAt));
  if (after === "" && between !== "") {
    // One of the two parts leaves the end of the note and the other one arrives there, so they trade their endings.
    const [sectionBody, sectionEnding] = splitEnding(section);
    const [betweenBody, betweenEnding] = splitEnding(between);
    section = sectionBody + betweenEnding;
    between = betweenBody + sectionEnding;
  }
  return before + (dropAt > start ? between + section : section + between) + after;
}
