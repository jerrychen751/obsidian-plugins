import { StreamLanguage } from "@codemirror/language";
import type { Extension, Range } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { editorLivePreviewField } from "./obsidian.ts";

const mousedownByView = new WeakMap<EditorView, { mousedown: boolean }>();

const obsidianMarkdown = StreamLanguage.define<{ fenceChar: string; fenceLen: number }>({
  startState: () => ({ fenceChar: "", fenceLen: 0 }),
  token(stream, state) {
    const fence = /^(?:> ?)*[ \t]*(`{3,}|~{3,})/.exec(stream.string);
    if (fence) {
      const marker = fence[1] ?? "";
      const char = marker[0] ?? "";
      stream.skipToEnd();
      if (!state.fenceChar) {
        state.fenceChar = char;
        state.fenceLen = marker.length;
        return "HyperMD-codeblock HyperMD-codeblock-bg HyperMD-codeblock-begin";
      }
      if (char === state.fenceChar && marker.length >= state.fenceLen) {
        state.fenceChar = "";
        state.fenceLen = 0;
        return "HyperMD-codeblock HyperMD-codeblock-bg HyperMD-codeblock-end";
      }
      return "HyperMD-codeblock HyperMD-codeblock-bg hmd-codeblock";
    }
    stream.skipToEnd();
    if (state.fenceChar) return "HyperMD-codeblock HyperMD-codeblock-bg hmd-codeblock";
    if (/^#{1,6}\s/.test(stream.string)) return "HyperMD-header";
    if (/^[ \t]*(?:[-*+]|\d+\.)\s/.test(stream.string)) return "HyperMD-list-line";
    return null;
  },
  tokenTable: Object.fromEntries(
    [
      "HyperMD-codeblock",
      "HyperMD-codeblock-begin",
      "HyperMD-codeblock-end",
      "HyperMD-codeblock-bg",
      "hmd-codeblock",
      "HyperMD-header",
      "HyperMD-list-line",
    ].map((name) => [name, tags.monospace]),
  ),
});

export function createObsidianLivePreview(enableCodeExtensionNumbering = false): Extension {
  // Mirrors Obsidian's capture-phase mousedown gate: Live Preview skips rebuilds while the pointer is down.
  const mousedownGate = ViewPlugin.fromClass(
    class {
      private readonly view: EditorView;
      private readonly onMouseDown: () => void;
      private readonly onRelease: () => void;

      constructor(view: EditorView) {
        this.view = view;
        const flag = { mousedown: false };
        mousedownByView.set(view, flag);
        this.onMouseDown = () => {
          flag.mousedown = true;
        };
        this.onRelease = () => {
          flag.mousedown = false;
        };
        view.dom.addEventListener("mousedown", this.onMouseDown, { capture: true });
        window.addEventListener("mouseup", this.onRelease);
        window.addEventListener("blur", this.onRelease);
      }

      destroy(): void {
        this.view.dom.removeEventListener("mousedown", this.onMouseDown, { capture: true });
        window.removeEventListener("mouseup", this.onRelease);
        window.removeEventListener("blur", this.onRelease);
        mousedownByView.delete(this.view);
      }
    },
  );

  // Mirrors Obsidian's OK.update formatter gate: rebuilds only when !mousedown and doc/viewport/selection/mode changed.
  const livePreviewFormatter = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;

      constructor(view: EditorView) {
        syncSourceViewClass(view);
        this.decorations = buildLivePreviewDecorations(view, enableCodeExtensionNumbering);
      }

      update(update: ViewUpdate): void {
        const modeChanged = update.startState.field(editorLivePreviewField) !== update.state.field(editorLivePreviewField);
        if (modeChanged) syncSourceViewClass(update.view);
        if (mousedownByView.get(update.view)?.mousedown) {
          this.decorations = this.decorations.map(update.changes);
          return;
        }
        if (update.docChanged || update.viewportChanged || update.selectionSet || modeChanged) {
          this.decorations = buildLivePreviewDecorations(update.view, enableCodeExtensionNumbering);
        }
      }
    },
    { decorations: (plugin) => plugin.decorations },
  );

  // Mirrors Obsidian's List-Indent ViewPlugin, which writes inline text-indent and padding-inline-start onto list lines.
  const listIndentPlugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;

      constructor(view: EditorView) {
        this.decorations = buildListIndentDecorations(view);
      }

      update(update: ViewUpdate): void {
        if (update.docChanged || update.viewportChanged) {
          this.decorations = buildListIndentDecorations(update.view);
        }
      }
    },
    { decorations: (plugin) => plugin.decorations },
  );

  return [
    obsidianMarkdown,
    editorLivePreviewField.init(() => true),
    mousedownGate,
    livePreviewFormatter,
    listIndentPlugin,
  ];
}

function syncSourceViewClass(view: EditorView): void {
  const container = view.dom.closest(".markdown-source-view");
  if (!container) return;
  container.classList.toggle("is-live-preview", view.state.field(editorLivePreviewField));
}

function buildLivePreviewDecorations(view: EditorView, enableCodeExtensionNumbering: boolean): DecorationSet {
  const { doc } = view.state;
  const livePreview = view.state.field(editorLivePreviewField);
  const ranges: Range<Decoration>[] = [];
  let fenceChar = "";
  let fenceLen = 0;
  let codeLineNumber = 0;

  for (let n = 1; n <= doc.lines; n++) {
    const line = doc.line(n);
    const fence = matchFence(line.text, fenceChar, fenceLen);
    if (fence.changed) {
      const cls = fence.opening
        ? "HyperMD-codeblock HyperMD-codeblock-bg HyperMD-codeblock-begin"
        : "HyperMD-codeblock HyperMD-codeblock-bg HyperMD-codeblock-end";
      ranges.push(Decoration.line({ class: cls }).range(line.from));
      fenceChar = fence.fenceChar;
      fenceLen = fence.fenceLen;
      codeLineNumber = 0;
      continue;
    }
    if (fenceChar) {
      codeLineNumber++;
      const attrs = enableCodeExtensionNumbering ? { "data-line-number": String(codeLineNumber) } : undefined;
      const cls = enableCodeExtensionNumbering
        ? "HyperMD-codeblock HyperMD-codeblock-bg code-extension-numbered"
        : "HyperMD-codeblock HyperMD-codeblock-bg";
      ranges.push(Decoration.line({ class: cls, attributes: attrs }).range(line.from));
      continue;
    }

    const heading = /^(#{1,6}) /.exec(line.text);
    if (heading) {
      const level = heading[1]?.length ?? 1;
      ranges.push(Decoration.line({ class: `HyperMD-header HyperMD-header-${level}` }).range(line.from));
      if (livePreview && !isSelectionTouching(view, line.from, line.to)) {
        ranges.push(Decoration.replace({}).range(line.from, line.from + heading[0].length));
      }
    } else if (/^> /.test(line.text)) {
      ranges.push(Decoration.line({ class: "HyperMD-quote" }).range(line.from));
    }

    if (livePreview) addInlineDecorations(view, line.from, line.text, ranges);

    const list = parseListLine(line.text);
    if (!list) continue;
    const taskCls = list.kind === "task" ? " HyperMD-task-line" : "";
    ranges.push(Decoration.line({ class: `HyperMD-list-line HyperMD-list-line-${list.level}${taskCls}` }).range(line.from));
    if (livePreview) addListMarkerDecoration(view, line.from, list, ranges);
  }

  return Decoration.set(ranges, true);
}

class BulletWidget extends WidgetType {
  toDOM(): HTMLElement {
    const outer = document.createElement("span");
    outer.className = "cm-formatting cm-formatting-list cm-formatting-list-ul";
    const bullet = document.createElement("span");
    bullet.className = "list-bullet";
    // Obsidian keeps the transparent '-' text inside .list-bullet so the centered dot holds real glyph width.
    bullet.textContent = "-";
    outer.appendChild(bullet);
    outer.append(" ");
    return outer;
  }
}

class TaskCheckboxWidget extends WidgetType {
  private readonly checked: boolean;

  constructor(checked: boolean) {
    super();
    this.checked = checked;
  }

  eq(other: TaskCheckboxWidget): boolean {
    return other.checked === this.checked;
  }

  toDOM(): HTMLElement {
    const input = document.createElement("input");
    input.type = "checkbox";
    input.className = "task-list-item-checkbox";
    input.checked = this.checked;
    return input;
  }
}

const bulletWidget = new BulletWidget();
const checkedTaskWidget = new TaskCheckboxWidget(true);
const uncheckedTaskWidget = new TaskCheckboxWidget(false);

function addListMarkerDecoration(
  view: EditorView,
  lineFrom: number,
  list: NonNullable<ReturnType<typeof parseListLine>>,
  ranges: Range<Decoration>[],
): void {
  const markerFrom = lineFrom + list.indentLen;
  const markerTo = lineFrom + list.markerLen;
  if (isSelectionTouching(view, markerFrom, markerTo)) return;
  if (list.kind === "ul") {
    ranges.push(Decoration.replace({ widget: bulletWidget }).range(markerFrom, markerTo));
  } else if (list.kind === "task") {
    ranges.push(Decoration.replace({ widget: list.checked ? checkedTaskWidget : uncheckedTaskWidget }).range(markerFrom, markerTo));
  } else {
    ranges.push(Decoration.mark({ class: "cm-formatting cm-formatting-list cm-formatting-list-ol" }).range(markerFrom, markerTo));
  }
}

function addInlineDecorations(view: EditorView, lineFrom: number, text: string, ranges: Range<Decoration>[]): void {
  const patterns: { regex: RegExp; markerLen: number; className: string }[] = [
    { regex: /\*\*([^*\n]+)\*\*/g, markerLen: 2, className: "cm-strong" },
    { regex: /(?<!\*)\*([^*\n]+)\*(?!\*)/g, markerLen: 1, className: "cm-em" },
    { regex: /`([^`\n]+)`/g, markerLen: 1, className: "cm-inline-code" },
  ];

  for (const { regex, markerLen, className } of patterns) {
    for (const match of text.matchAll(regex)) {
      const start = lineFrom + (match.index ?? 0);
      const end = start + match[0].length;
      ranges.push(Decoration.mark({ class: className }).range(start + markerLen, end - markerLen));
      if (!isSelectionTouching(view, start, end)) {
        ranges.push(Decoration.replace({}).range(start, start + markerLen));
        ranges.push(Decoration.replace({}).range(end - markerLen, end));
      }
    }
  }

  for (const match of text.matchAll(/(^|\s)(#[A-Za-z][\w/-]*)/g)) {
    const prefixLen = match[1]?.length ?? 0;
    const start = lineFrom + (match.index ?? 0) + prefixLen;
    const end = start + (match[2]?.length ?? 0);
    ranges.push(Decoration.mark({ class: "cm-hashtag cm-hashtag-begin cm-hashtag-end" }).range(start, end));
  }

  for (const match of text.matchAll(/%%[^%\n]+%%/g)) {
    const start = lineFrom + (match.index ?? 0);
    const end = start + match[0].length;
    if (!isSelectionTouching(view, start, end)) {
      ranges.push(Decoration.replace({}).range(start, end));
    }
  }
}

function buildListIndentDecorations(view: EditorView): DecorationSet {
  const { doc } = view.state;
  const ranges: Range<Decoration>[] = [];
  let fenceChar = "";
  let fenceLen = 0;

  for (let n = 1; n <= doc.lines; n++) {
    const line = doc.line(n);
    const fence = matchFence(line.text, fenceChar, fenceLen);
    if (fence.changed) {
      fenceChar = fence.fenceChar;
      fenceLen = fence.fenceLen;
      continue;
    }
    if (fenceChar) continue;

    const list = parseListLine(line.text);
    if (!list) continue;
    const hangPx = list.kind === "ol" ? 28 : 24;
    const padPx = (list.level - 1) * 28 + hangPx;
    ranges.push(
      Decoration.line({
        attributes: { style: `text-indent: -${hangPx}px; padding-inline-start: ${padPx}px;` },
      }).range(line.from),
    );
  }
  return Decoration.set(ranges, true);
}

function parseListLine(text: string): { level: number; indentLen: number; markerLen: number; kind: "ul" | "ol" | "task"; checked: boolean } | undefined {
  const taskMatch = /^([ \t]*)([-*+]) \[([ xX])\] /.exec(text);
  if (taskMatch) {
    const indent = taskMatch[1] ?? "";
    return { level: computeIndentLevel(indent), indentLen: indent.length, markerLen: taskMatch[0].length, kind: "task", checked: (taskMatch[3] ?? " ").toLowerCase() === "x" };
  }
  const ulMatch = /^([ \t]*)([-*+]) /.exec(text);
  if (ulMatch) {
    const indent = ulMatch[1] ?? "";
    return { level: computeIndentLevel(indent), indentLen: indent.length, markerLen: ulMatch[0].length, kind: "ul", checked: false };
  }
  const olMatch = /^([ \t]*)(\d+\.) /.exec(text);
  if (olMatch) {
    const indent = olMatch[1] ?? "";
    return { level: computeIndentLevel(indent), indentLen: indent.length, markerLen: olMatch[0].length, kind: "ol", checked: false };
  }
  return undefined;
}

function computeIndentLevel(indent: string): number {
  let cols = 0;
  for (const ch of indent) cols += ch === "\t" ? 4 : 1;
  return Math.min(3, Math.floor(cols / 2) + 1);
}

function isSelectionTouching(view: EditorView, from: number, to: number): boolean {
  for (const range of view.state.selection.ranges) {
    if (range.from <= to && range.to >= from) return true;
  }
  return false;
}

function matchFence(
  text: string,
  currentChar: string,
  currentLen: number,
): { changed: boolean; opening: boolean; fenceChar: string; fenceLen: number } {
  const match = /^(?:> ?)*[ \t]*(`{3,}|~{3,})/.exec(text);
  if (!match) return { changed: false, opening: false, fenceChar: currentChar, fenceLen: currentLen };
  const marker = match[1] ?? "";
  const char = marker[0] ?? "";
  if (!currentChar) {
    return { changed: true, opening: true, fenceChar: char, fenceLen: marker.length };
  }
  if (char === currentChar && marker.length >= currentLen) {
    return { changed: true, opening: false, fenceChar: "", fenceLen: 0 };
  }
  return { changed: false, opening: false, fenceChar: currentChar, fenceLen: currentLen };
}
