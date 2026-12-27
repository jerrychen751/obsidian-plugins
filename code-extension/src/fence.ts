// Text-only helpers for fenced code blocks. Nothing here imports Obsidian, so Node can run it in a test.

interface Fence {
  // Indentation or "> " quote markers in front of the fence; code lines repeat it. A list marker on the
  // fence line counts as spaces here, which is how the lines after it are indented.
  prefix: string;
  marker: string;
  language: string;
  title: string | undefined;
  isNoSave: boolean;
}

export interface Block {
  beginLine: number;
  endLine: number;
  fence: Fence;
  code: string;
}

interface OutputEdit {
  fromLine: number;
  // Exclusive.
  toLine: number;
  newLines: string[];
  // Image files the replaced output linked to, which the caller deletes.
  oldImages: string[];
}

export const OUTPUT_LANGUAGE = "output";

function parseFence(line: string): Fence | null {
  const match = /^([\s>]*(?:(?:[-*+]|\d+[.)])\s+)?)(`{3,}|~{3,})\s*([^\s`{,]*)(.*)$/.exec(line);
  const rest = match?.[4] ?? "";
  // A backtick after the opening run makes the line inline code, such as ```npm install```.
  if (!match || (match[2]?.startsWith("`") && rest.includes("`"))) return null;
  return {
    prefix: (match[1] ?? "").replace(/[^\s>]/g, " "),
    marker: match[2] ?? "",
    language: (match[3] ?? "").toLowerCase(),
    title: /\btitle=(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(rest)?.slice(1).find((group) => group !== undefined),
    isNoSave: /\bnosave\b/.test(rest),
  };
}

export function findBlocks(rawLines: string[]): Block[] {
  const lines = rawLines.map((line) => line.replace(/\r$/, ""));
  const blocks: Block[] = [];
  let open: { beginLine: number; fence: Fence } | null = null;
  lines.forEach((line, n) => {
    const fence = parseFence(line);
    if (!open) {
      if (fence) open = { beginLine: n, fence };
      return;
    }
    // A closing fence repeats the opening character, is at least as long, and carries no language. It sits in the same
    // quote as the opening fence and less than four spaces deeper, or Markdown reads it as a line of code.
    const countQuotes = (prefix: string): number => prefix.split(">").length - 1;
    const isClosing = fence && fence.marker[0] === open.fence.marker[0] && fence.marker.length >= open.fence.marker.length &&
      line.slice(fence.prefix.length).trim() === fence.marker && countQuotes(fence.prefix) === countQuotes(open.fence.prefix) &&
      fence.prefix.length - open.fence.prefix.length < 4;
    if (!isClosing) return;
    const prefixLength = open.fence.prefix.length;
    const code = lines.slice(open.beginLine + 1, n).map((codeLine) => {
      const lead = /^[\s>]*/.exec(codeLine)?.[0].length ?? 0;
      return codeLine.slice(Math.min(lead, prefixLength));
    }).join("\n");
    blocks.push({ beginLine: open.beginLine, endLine: n, fence: open.fence, code });
    open = null;
  });
  return blocks;
}

// The note may have changed since the run started, so the block is found again by its code, nearest to where it was.
export function findBlock(lines: string[], code: string, hintLine: number): Block | null {
  const normalizedCode = code.replace(/\r\n/g, "\n").trimEnd();
  let best: Block | null = null;
  for (const block of findBlocks(lines)) {
    if (block.fence.language === OUTPUT_LANGUAGE || block.code.trimEnd() !== normalizedCode) continue;
    if (!best || Math.abs(block.beginLine - hintLine) < Math.abs(best.beginLine - hintLine)) best = block;
  }
  return best;
}

// Builds the change that puts saved output directly below a block, replacing the output of an earlier run.
export function buildOutputEdit(rawLines: string[], block: Block, output: string, images: string[]): OutputEdit {
  const lines = rawLines.map((line) => line.replace(/\r$/, ""));
  const prefix = block.fence.prefix;
  let n = block.endLine + 1;
  const oldImages: string[] = [];
  let toLine = n;
  if (lines[n] !== undefined && /^[\s>]*$/.test(lines[n]!)) n++;
  const next = lines[n] === undefined ? null : parseFence(lines[n]!);
  if (next?.language === OUTPUT_LANGUAGE) {
    const saved = findBlocks(lines.slice(n))[0];
    // Saved output never holds a run of backticks as long as its own fence. A block that does has lost its closing
    // fence and runs on into the note, so it is left alone and the new output goes above it.
    if (saved && !saved.code.includes(saved.fence.marker)) toLine = n + saved.endLine + 1;
  }
  // Image links sit right after the output block, or right after the code block when a run printed nothing.
  let scan = toLine === block.endLine + 1 ? n : toLine;
  while (lines[scan] !== undefined) {
    const image = /^!\[\[(code-output-[\w-]+\.png)\]\]$/.exec(lines[scan]!.slice(prefix.length).trim());
    if (!image) break;
    oldImages.push(image[1]!);
    toLine = ++scan;
  }

  const newLines: string[] = [];
  const text = output.replace(/\s+$/, "");
  if (text !== "" || images.length > 0) newLines.push(prefix.trimEnd());
  if (text !== "") {
    // The fence must be longer than any run of backticks the output itself contains.
    let longest = 2;
    for (const match of text.matchAll(/`+/g)) {
      if (match[0].length > longest) longest = match[0].length;
    }
    const marker = "`".repeat(longest + 1);
    newLines.push(prefix + marker + OUTPUT_LANGUAGE, ...text.replace(/\r\n/g, "\n").split("\n").map((line) => prefix + line), prefix + marker);
  }
  for (const image of images) newLines.push(`${prefix}![[${image}]]`);
  return { fromLine: block.endLine + 1, toLine, newLines, oldImages };
}

export interface LineEdit {
  // Offset inside the line.
  at: number;
  remove: number;
  insert: string;
}

// One edit per line, or null for a line that stays as it is. Comments every line, or uncomments when
// every non-blank line is already a comment, as VS Code does.
export function buildCommentEdits(lines: string[], marker: string): (LineEdit | null)[] {
  const filled = lines.filter((line) => line.trim() !== "");
  if (filled.length === 0) return lines.map(() => null);
  if (filled.every((line) => line.trimStart().startsWith(marker))) {
    return lines.map((line) => {
      const at = line.indexOf(marker);
      if (at < 0) return null;
      return { at, remove: marker.length + (line[at + marker.length] === " " ? 1 : 0), insert: "" };
    });
  }
  // The marker goes at the shallowest indentation of the selection, so nested code stays aligned.
  const depth = Math.min(...filled.map((line) => line.length - line.trimStart().length));
  return lines.map((line) => (line.trim() === "" ? null : { at: depth, remove: 0, insert: marker + " " }));
}
