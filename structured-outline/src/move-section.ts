export type DropPlace = "before" | "after" | "inside";

// A heading of the note, with the offset in the text where its line starts.
interface HeadingSpot {
  level: number;
  start: number;
}

function findSectionEnd(text: string, headings: HeadingSpot[], index: number): number {
  const level = headings[index]!.level;
  return headings.slice(index + 1).find((heading) => heading.level <= level)?.start ?? text.length;
}

// Splits off the newlines at the end, because they belong to the place in the note and not to the section.
function splitEnding(text: string): [body: string, ending: string] {
  const body = text.replace(/\n+$/, "");
  return [body, text.slice(body.length)];
}

// Moves the section of headings[from], with everything under it, next to or into the section of headings[to]. It takes the level of its new place, and the headings inside it shift by the same amount. A move into itself or to a level below 6 is impossible and returns null.
export function moveSection(text: string, headings: HeadingSpot[], from: number, to: number, place: DropPlace): string | null {
  const start = headings[from]!.start;
  const end = findSectionEnd(text, headings, from);
  const target = headings[to]!;
  if (target.start >= start && target.start < end) return null;

  const shift = target.level + (place === "inside" ? 1 : 0) - headings[from]!.level;
  const inner = headings.filter((heading) => heading.start >= start && heading.start < end);
  if (inner.some((heading) => heading.level + shift > 6)) return null;

  let section = "";
  let copied = start;
  for (const heading of inner) {
    section += text.slice(copied, heading.start);
    copied = heading.start;
    // A heading underlined with === or --- has no # to count, so it keeps its level.
    if (text[heading.start] !== "#") continue;
    section += "#".repeat(heading.level + shift);
    copied += heading.level;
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
