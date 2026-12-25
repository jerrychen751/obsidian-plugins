// Text-only parser and edit builders for dropdown blocks. No Obsidian imports so Node can run unit tests directly.

export const OPEN_MARKER = "%%dropdown%%";
const CLOSE_MARKER = "%%/dropdown%%";

export interface DropdownBlock {
  openLine: number;
  closeLine: number;
  // Column right before OPEN_MARKER on openLine.
  titleEndCol: number;
  depth: number;
}

export interface LineRangeEdit {
  // 0-based inclusive line range to replace.
  fromLine: number;
  toLine: number;
  newLines: string[];
  cursorLine: number;
  cursorCh: number;
  // 0-based line of the newly created opener, or undefined for unwrap edits.
  openMarkerLine: number | undefined;
}

function matchOpenMarker(line: string): number | undefined {
  const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (clean.trim() === CLOSE_MARKER || !clean.endsWith(OPEN_MARKER)) return undefined;
  return clean.length - OPEN_MARKER.length;
}

// Finds every paired dropdown block in document order by openLine, skipping fenced code blocks and unmatched markers.
export function findDropdowns(lines: string[]): DropdownBlock[] {
  const maxNestingDepth = 16;
  const blocks: DropdownBlock[] = [];
  const stack: Array<{ openLine: number; titleEndCol: number; depth: number }> = [];
  let overflowDepth = 0;
  let activeFence: { char: string; length: number } | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (activeFence) {
      const trimmed = line.trim();
      if (trimmed.length >= activeFence.length && trimmed.split("").every((ch) => ch === activeFence!.char)) {
        activeFence = undefined;
      }
      continue;
    }
    const fenceMatch = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch && fenceMatch[1] && !(fenceMatch[1][0] === "`" && (fenceMatch[2] ?? "").includes("`"))) {
      activeFence = { char: fenceMatch[1][0]!, length: fenceMatch[1].length };
      continue;
    }
    if (line.trim() === CLOSE_MARKER) {
      if (overflowDepth > 0) {
        overflowDepth--;
        continue;
      }
      const opener = stack.pop();
      if (!opener) continue;
      blocks.push({ openLine: opener.openLine, closeLine: i, titleEndCol: opener.titleEndCol, depth: opener.depth });
      continue;
    }
    const titleEndCol = matchOpenMarker(line);
    if (titleEndCol !== undefined) {
      if (stack.length >= maxNestingDepth) overflowDepth++;
      else stack.push({ openLine: i, titleEndCol, depth: stack.length });
    }
  }

  blocks.sort((a, b) => a.openLine - b.openLine);
  return blocks;
}

// Returns the innermost dropdown containing the 0-based line, or undefined when outside all dropdowns.
export function findDropdownAtLine(blocks: DropdownBlock[], line: number): DropdownBlock | undefined {
  let innermost: DropdownBlock | undefined;
  for (const block of blocks) {
    if (block.openLine <= line && line <= block.closeLine) innermost = block;
  }
  return innermost;
}

export function buildWrapSelectionEdit(lines: string[], fromLine: number, toLine: number): LineRangeEdit {
  const start = Math.max(0, Math.min(fromLine, toLine));
  const end = Math.min(lines.length - 1, Math.max(fromLine, toLine));

  let firstContent = start;
  while (firstContent <= end && (lines[firstContent] ?? "").trim() === "") firstContent++;
  if (firstContent > end) return buildInsertEmptyEdit(lines, start);

  let lastContent = end;
  while (lastContent > firstContent && (lines[lastContent] ?? "").trim() === "") lastContent--;

  // If the first selected line already opens a dropdown, nest it under a new outer title so markers stay balanced.
  const firstLine = lines[firstContent] ?? "";
  if (matchOpenMarker(firstLine) !== undefined) {
    return {
      fromLine: firstContent,
      toLine: lastContent,
      newLines: [OPEN_MARKER, ...lines.slice(firstContent, lastContent + 1), CLOSE_MARKER],
      cursorLine: firstContent,
      cursorCh: 0,
      openMarkerLine: firstContent,
    };
  }

  const titleLine = `${firstLine}${OPEN_MARKER}`;
  const bodyLines = firstContent === lastContent ? [""] : lines.slice(firstContent + 1, lastContent + 1);
  return {
    fromLine: firstContent,
    toLine: lastContent,
    newLines: [titleLine, ...bodyLines, CLOSE_MARKER],
    cursorLine: firstContent + 1,
    cursorCh: 0,
    openMarkerLine: firstContent,
  };
}

export function buildTurnLineEdit(lines: string[], line: number): LineRangeEdit | undefined {
  const safeLine = Math.max(0, Math.min(lines.length - 1, line));
  const current = lines[safeLine] ?? "";
  if (current.trim() === "") return buildInsertEmptyEdit(lines, safeLine);
  if (matchOpenMarker(current) !== undefined) return undefined;
  return {
    fromLine: safeLine,
    toLine: safeLine,
    newLines: [`${current}${OPEN_MARKER}`, "", CLOSE_MARKER],
    cursorLine: safeLine + 1,
    cursorCh: 0,
    openMarkerLine: safeLine,
  };
}

export function buildInsertEmptyEdit(lines: string[], line: number): LineRangeEdit {
  const safeLine = Math.max(0, Math.min(lines.length - 1, line));
  const current = lines[safeLine] ?? "";
  if (current.trim() === "") {
    return {
      fromLine: safeLine,
      toLine: safeLine,
      newLines: [OPEN_MARKER, "", CLOSE_MARKER],
      cursorLine: safeLine,
      cursorCh: 0,
      openMarkerLine: safeLine,
    };
  }
  return {
    fromLine: safeLine,
    toLine: safeLine,
    newLines: [current, OPEN_MARKER, "", CLOSE_MARKER],
    cursorLine: safeLine + 1,
    cursorCh: 0,
    openMarkerLine: safeLine + 1,
  };
}

export function buildUnwrapEdit(lines: string[], block: DropdownBlock): LineRangeEdit {
  const openText = (lines[block.openLine] ?? "").slice(0, block.titleEndCol);
  const bodyLines = lines.slice(block.openLine + 1, block.closeLine);
  return {
    fromLine: block.openLine,
    toLine: block.closeLine,
    newLines: [openText, ...bodyLines],
    cursorLine: block.openLine,
    cursorCh: openText.length,
    openMarkerLine: undefined,
  };
}
