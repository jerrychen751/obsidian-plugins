// Pure heading text parser with zero regex lookbehinds (safe on iOS WebKit < 16.4) and no Obsidian imports.

export type HeadingToken =
  | { kind: "text"; value: string }
  | { kind: "code"; value: string }
  | { kind: "math"; value: string };

function isEscaped(source: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && source[i] === "\\"; i--) backslashes++;
  return backslashes % 2 === 1;
}

function findInlineMathEnd(source: string, openIndex: number): number {
  const afterOpen = source[openIndex + 1];
  if (!afterOpen || /\s/.test(afterOpen) || afterOpen === "$") return -1;
  for (let i = openIndex + 1; i < source.length; i++) {
    if (source[i] === "\\") {
      i++;
      continue;
    }
    if (source[i] !== "$") continue;
    const beforeClose = source[i - 1];
    const afterClose = source[i + 1];
    if (i > openIndex + 1 && beforeClose !== undefined && !/\s/.test(beforeClose) && !(afterClose !== undefined && /\d/.test(afterClose))) {
      return i;
    }
    return -1;
  }
  return -1;
}

export function stripMarkup(text: string): string {
  let result = text
    .replace(/!?\[\[(?:[^\]|]*\|)?([^\]]+)\]\]/g, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<\/?[a-zA-Z][^>]*>/g, "")
    .replace(/(\*\*|__|~~|==)(.+?)\1/g, "$2");
  while (true) {
    const next = result.replace(/(^|[^\w\\])([*_])(.+?)\2(?!\w)/g, "$1$3");
    if (next === result) break;
    result = next;
  }
  return result.replace(/\\([\\`*_{}[\]()#+\-.!$|~=<>])/g, "$1");
}

export function parseHeadingTokens(source: string): HeadingToken[] {
  const tokens: HeadingToken[] = [];
  let textStart = 0;
  let i = 0;

  const flushText = (end: number): void => {
    if (end <= textStart) return;
    const stripped = stripMarkup(source.slice(textStart, end));
    if (stripped !== "") tokens.push({ kind: "text", value: stripped });
  };

  while (i < source.length) {
    const ch = source[i];
    if (ch === "`" && !isEscaped(source, i)) {
      let tickLen = 1;
      while (source[i + tickLen] === "`") tickLen++;
      const delim = "`".repeat(tickLen);
      const closeAt = source.indexOf(delim, i + tickLen);
      if (closeAt > i + tickLen) {
        flushText(i);
        tokens.push({ kind: "code", value: source.slice(i + tickLen, closeAt).trim() });
        i = closeAt + tickLen;
        textStart = i;
        continue;
      }
      i += tickLen;
      continue;
    }

    if (ch === "$" && !isEscaped(source, i)) {
      if (source[i + 1] === "$") {
        let closeAt = source.indexOf("$$", i + 2);
        while (closeAt !== -1 && isEscaped(source, closeAt)) {
          closeAt = source.indexOf("$$", closeAt + 1);
        }
        if (closeAt > i + 2) {
          flushText(i);
          tokens.push({ kind: "math", value: source.slice(i + 2, closeAt) });
          i = closeAt + 2;
          textStart = i;
          continue;
        }
      } else {
        const closeAt = findInlineMathEnd(source, i);
        if (closeAt !== -1) {
          flushText(i);
          tokens.push({ kind: "math", value: source.slice(i + 1, closeAt) });
          i = closeAt + 1;
          textStart = i;
          continue;
        }
      }
    }

    i++;
  }

  flushText(source.length);
  return tokens;
}
