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
  // Set for unwrap edits so the editor can remove only the two boundary markers without resetting inner dropdown state.
  unwrapBlock: DropdownBlock | undefined;
}

interface ActiveFence {
  char: string;
  length: number;
  quoteDepth: number;
  indent: number;
}

function stripCr(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

function matchOpenMarker(line: string): number | undefined {
  const clean = line.replace(/[ \t\r]+$/, "");
  if (!clean.endsWith(OPEN_MARKER)) return undefined;
  return clean.length - OPEN_MARKER.length;
}

export function isMarkerLine(line: string): boolean {
  return matchOpenMarker(line) !== undefined || line.trim() === CLOSE_MARKER;
}

function splitQuotePrefix(line: string): { quoteDepth: number; rest: string } {
  let rest = stripCr(line);
  let quoteDepth = 0;
  while (true) {
    const match = /^[ \t]*>[ \t]?(.*)$/.exec(rest);
    if (!match) break;
    quoteDepth++;
    rest = match[1] ?? "";
  }
  return { quoteDepth, rest };
}

function updateFenceState(line: string, activeFence: ActiveFence | undefined): { activeFence: ActiveFence | undefined; isInside: boolean } {
  const { quoteDepth, rest } = splitQuotePrefix(line);
  if (activeFence) {
    if (quoteDepth < activeFence.quoteDepth) {
      // Leaving the blockquote closes any fence opened inside it; re-evaluate this line outside the fence.
      return updateFenceState(line, undefined);
    }
    if (quoteDepth === activeFence.quoteDepth) {
      const lead = /^([ ]*)/.exec(rest)?.[1] ?? "";
      const hasLeadingTab = rest.startsWith("\t");
      const tail = rest.slice(lead.length).replace(/[ \t]+$/, "");
      const isCloser =
        !hasLeadingTab &&
        lead.length <= activeFence.indent + 3 &&
        tail.length >= activeFence.length &&
        tail.split("").every((ch) => ch === activeFence.char);
      if (isCloser) return { activeFence: undefined, isInside: true };
    }
    return { activeFence, isInside: true };
  }

  const openMatch = /^([ ]*)(`{3,}|~{3,})(.*)$/.exec(rest);
  if (openMatch && openMatch[2]) {
    const marker = openMatch[2];
    const info = openMatch[3] ?? "";
    if (!(marker[0] === "`" && info.includes("`"))) {
      return {
        activeFence: { char: marker[0]!, length: marker.length, quoteDepth, indent: openMatch[1]?.length ?? 0 },
        isInside: true,
      };
    }
  }
  return { activeFence: undefined, isInside: false };
}

function getFenceBoundaryState(lines: string[], targetLine: number): { openBefore: boolean; openAfter: boolean; isInside: boolean } {
  let activeFence: ActiveFence | undefined;
  const limit = Math.min(targetLine, lines.length - 1);
  for (let i = 0; i <= limit; i++) {
    const openBefore = activeFence !== undefined;
    const step = updateFenceState(lines[i] ?? "", activeFence);
    activeFence = step.activeFence;
    if (i === targetLine) return { openBefore, openAfter: activeFence !== undefined, isInside: step.isInside };
  }
  return { openBefore: false, openAfter: false, isInside: false };
}

export function isLineInsideCodeFence(lines: string[], targetLine: number): boolean {
  return getFenceBoundaryState(lines, targetLine).isInside;
}

// Finds every paired dropdown block in document order by openLine, skipping fenced code blocks and unmatched markers.
export function findDropdowns(lines: string[]): DropdownBlock[] {
  const maxNestingDepth = 16;
  const blocks: DropdownBlock[] = [];
  const stack: Array<{ openLine: number; titleEndCol: number }> = [];
  let overflowDepth = 0;
  let activeFence: ActiveFence | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const step = updateFenceState(line, activeFence);
    activeFence = step.activeFence;
    if (step.isInside) continue;

    if (line.trim() === CLOSE_MARKER) {
      if (overflowDepth > 0) {
        overflowDepth--;
        continue;
      }
      const opener = stack.pop();
      if (!opener) continue;
      blocks.push({ openLine: opener.openLine, closeLine: i, titleEndCol: opener.titleEndCol, depth: 0 });
      continue;
    }
    const titleEndCol = matchOpenMarker(line);
    if (titleEndCol !== undefined) {
      if (stack.length >= maxNestingDepth) overflowDepth++;
      else stack.push({ openLine: i, titleEndCol });
    }
  }

  blocks.sort((a, b) => a.openLine - b.openLine);
  // Assign nesting depth from paired blocks only so unclosed openers never inflate downstream depths.
  const activeEnds: number[] = [];
  for (const block of blocks) {
    while (activeEnds.length > 0 && activeEnds[activeEnds.length - 1]! < block.openLine) activeEnds.pop();
    block.depth = activeEnds.length;
    activeEnds.push(block.closeLine);
  }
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

export function buildWrapSelectionEdit(lines: string[], fromLine: number, toLine: number): LineRangeEdit | undefined {
  if (lines.length === 0) return undefined;
  const start = Math.max(0, Math.min(fromLine, toLine));
  const end = Math.min(lines.length - 1, Math.max(fromLine, toLine));

  let firstContent = start;
  while (firstContent <= end && (lines[firstContent] ?? "").trim() === "") firstContent++;
  if (firstContent > end) {
    if (isLineInsideCodeFence(lines, start)) return undefined;
    return buildInsertEmptyEdit(lines, start);
  }

  let lastContent = end;
  while (lastContent > firstContent && (lines[lastContent] ?? "").trim() === "") lastContent--;

  // Expand to include any paired dropdown partially overlapping the selection so markers always stay balanced.
  const blocks = findDropdowns(lines);
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const block of blocks) {
      const openInside = block.openLine >= firstContent && block.openLine <= lastContent;
      const closeInside = block.closeLine >= firstContent && block.closeLine <= lastContent;
      if (openInside !== closeInside) {
        firstContent = Math.min(firstContent, block.openLine);
        lastContent = Math.max(lastContent, block.closeLine);
        expanded = true;
      }
    }
  }

  // Refuse wrapping if the opening title or the closing boundary would land inside an unclosed fenced code block.
  if (getFenceBoundaryState(lines, firstContent).isInside || getFenceBoundaryState(lines, lastContent).openAfter) return undefined;
  const firstLine = stripCr(lines[firstContent] ?? "");
  if (firstLine.trim() === CLOSE_MARKER) return undefined;

  // Nest an existing balanced dropdown under a fresh outer title line instead of attaching a second opener.
  if (matchOpenMarker(firstLine) !== undefined) {
    return {
      fromLine: firstContent,
      toLine: lastContent,
      newLines: [OPEN_MARKER, ...lines.slice(firstContent, lastContent + 1).map(stripCr), CLOSE_MARKER],
      cursorLine: firstContent,
      cursorCh: 0,
      openMarkerLine: firstContent,
      unwrapBlock: undefined,
    };
  }

  const titleLine = `${firstLine}${OPEN_MARKER}`;
  const bodyLines = firstContent === lastContent ? [""] : lines.slice(firstContent + 1, lastContent + 1).map(stripCr);
  return {
    fromLine: firstContent,
    toLine: lastContent,
    newLines: [titleLine, ...bodyLines, CLOSE_MARKER],
    cursorLine: firstContent + 1,
    cursorCh: 0,
    openMarkerLine: firstContent,
    unwrapBlock: undefined,
  };
}

export function buildTurnLineEdit(lines: string[], line: number): LineRangeEdit | undefined {
  if (lines.length === 0) return undefined;
  const safeLine = Math.max(0, Math.min(lines.length - 1, line));
  if (isLineInsideCodeFence(lines, safeLine)) return undefined;
  const current = stripCr(lines[safeLine] ?? "");
  if (current.trim() === "") return buildInsertEmptyEdit(lines, safeLine);
  if (isMarkerLine(current)) return undefined;
  return {
    fromLine: safeLine,
    toLine: safeLine,
    newLines: [`${current}${OPEN_MARKER}`, "", CLOSE_MARKER],
    cursorLine: safeLine + 1,
    cursorCh: 0,
    openMarkerLine: safeLine,
    unwrapBlock: undefined,
  };
}

export function buildInsertEmptyEdit(lines: string[], line: number): LineRangeEdit {
  const safeLine = Math.max(0, Math.min(Math.max(0, lines.length - 1), line));
  const current = stripCr(lines[safeLine] ?? "");
  if (current.trim() === "") {
    return {
      fromLine: safeLine,
      toLine: safeLine,
      newLines: [OPEN_MARKER, "", CLOSE_MARKER],
      cursorLine: safeLine,
      cursorCh: 0,
      openMarkerLine: safeLine,
      unwrapBlock: undefined,
    };
  }
  return {
    fromLine: safeLine,
    toLine: safeLine,
    newLines: [current, OPEN_MARKER, "", CLOSE_MARKER],
    cursorLine: safeLine + 1,
    cursorCh: 0,
    openMarkerLine: safeLine + 1,
    unwrapBlock: undefined,
  };
}

export function buildUnwrapEdit(lines: string[], block: DropdownBlock): LineRangeEdit {
  const openText = stripCr(lines[block.openLine] ?? "").slice(0, block.titleEndCol);
  const bodyLines = lines.slice(block.openLine + 1, block.closeLine).map(stripCr);
  return {
    fromLine: block.openLine,
    toLine: block.closeLine,
    newLines: [openText, ...bodyLines],
    cursorLine: block.openLine,
    cursorCh: openText.length,
    openMarkerLine: undefined,
    unwrapBlock: block,
  };
}
