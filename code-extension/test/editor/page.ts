// Runs in the browser: an editor as Obsidian sets it up, with the parts of the plugin that check code. The language servers run in Node.js, behind functions that the test adds to the page.
import { StreamLanguage } from "@codemirror/language";
import { EditorState, RangeSetBuilder, type Range } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { editorInfoField, MarkdownView, setIcon, type MarkdownPostProcessorContext } from "obsidian";
import { createBlockExtensions, decorateRenderedBlocks } from "../../src/blocks";
import type { Finding } from "../../src/code-intel/classify";
import type { CodeIntelService, Note } from "../../src/code-intel/service";
import { findBlocks } from "../../src/fence";
import { editorHighlighter } from "../../src/highlight";
import { createCodeIntelExtension } from "../../src/intel";
import type CodeExtension from "../../src/main";
import { getDefaultCommands } from "../../src/runner";

interface ReadingBlockSpec {
  language: string;
  code: string;
  title?: string;
}

declare global {
  interface Window {
    updateNoteInNode(note: Note): Promise<void>;
    removeNoteInNode(noteId: string): Promise<void>;
    readHoverInNode(note: Note, position: { line: number; character: number }): ReturnType<CodeIntelService["readHover"]>;
    showFindings(noteId: string, findings: Finding[]): void;
    recheck(notePath: string): void;
    refresh(): void;
    // Each editor goes by a name, which is the path of the note unless the note is open twice.
    createEditor(parent: Element, notePath: string, text: string, name?: string): void;
    // Opens a second editor for a table cell of a note, which Obsidian ties to the same note.
    createCellEditor(parent: Element, notePath: string, text: string): void;
    createHeaderPreview(parent: Element, text: string, name: string, options?: { showLineNumbers?: boolean }): void;
    createReadingPreview(parent: Element, blocks: ReadingBlockSpec[]): void;
    editors: Map<string, EditorView>;
    // The notes that the service was given and not told to forget.
    openNotes: Set<string>;
    // While this is set, notes are held back, and the path of each one that is asked for is kept.
    hold: { paths: string[]; released: Promise<void>; release: () => void } | undefined;
  }
}

// Obsidian's Markdown mode marks each line of a code block with these names.
const obsidianMarkdown = StreamLanguage.define<{ isInBlock: boolean }>({
  startState: () => ({ isInBlock: false }),
  token: (stream, state) => {
    const isFence = /^(?:> )?```/.test(stream.string);
    stream.skipToEnd();
    if (!isFence) return state.isInBlock ? "HyperMD-codeblock HyperMD-codeblock-bg hmd-codeblock" : null;
    state.isInBlock = !state.isInBlock;
    return `HyperMD-codeblock HyperMD-codeblock-bg HyperMD-codeblock-${state.isInBlock ? "begin" : "end"}`;
  },
  tokenTable: Object.fromEntries(["HyperMD-codeblock", "HyperMD-codeblock-begin", "HyperMD-codeblock-end", "HyperMD-codeblock-bg", "hmd-codeblock"].map((name) => [name, tags.monospace])),
});

function buildLineClasses({ state: { doc } }: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  let isInBlock = false;
  for (let n = 1; n <= doc.lines; n++) {
    const line = doc.line(n);
    const isFence = /^(?:> )?```/.test(line.text);
    if (isFence || isInBlock) {
      const edge = isFence
        ? isInBlock
          ? " HyperMD-codeblock-end HyperMD-codeblock-end-bg"
          : " HyperMD-codeblock-begin HyperMD-codeblock-begin-bg"
        : "";
      builder.add(line.from, line.from, Decoration.line({ class: `HyperMD-codeblock HyperMD-codeblock-bg${edge}` }));
    }
    if (isFence) isInBlock = !isInBlock;
  }
  return builder.finish();
}

const lineClasses = ViewPlugin.fromClass(class {
  decorations: DecorationSet;

  constructor(view: EditorView) {
    this.decorations = buildLineClasses(view);
  }

  update(update: ViewUpdate): void {
    if (update.docChanged) this.decorations = buildLineClasses(update.view);
  }
}, { decorations: (plugin) => plugin.decorations });

const findingsByNote = new Map<string, Finding[]>();
const service = {
  updateNote: (note: Note) => {
    window.openNotes.add(note.id);
    void window.updateNoteInNode(note);
  },
  removeNote: (noteId: string) => {
    window.openNotes.delete(noteId);
    void window.removeNoteInNode(noteId);
  },
  readHover: (note: Note, position: { line: number; character: number }) => {
    window.openNotes.add(note.id);
    return window.readHoverInNode(note, position);
  },
  getFindings: (noteId: string) => findingsByNote.get(noteId) ?? [],
} as CodeIntelService;

const { extension, showFindings, recheck, refresh } = createCodeIntelExtension({
  getService: () => service,
  createNote: async (file, text) => {
    window.hold?.paths.push(file.path);
    await window.hold?.released;
    return { id: file.path, text };
  },
});

window.showFindings = (noteId, findings) => {
  findingsByNote.set(noteId, findings);
  showFindings(noteId);
};
Object.assign(window, { recheck, refresh });
window.editors = new Map();
window.openNotes = new Set();
const createView = (parent: Element, info: MarkdownView, doc: string): EditorView =>
  new EditorView({ parent, state: EditorState.create({ doc, extensions: [obsidianMarkdown, editorInfoField.init(() => info), lineClasses, EditorView.lineWrapping, editorHighlighter, extension] }) });
window.createEditor = (parent, path, text, name = path) => {
  const info = Object.create(MarkdownView.prototype) as MarkdownView;
  const view = createView(parent, info, text);
  Object.assign(info, { file: { path }, editor: { cm: view } });
  window.editors.set(name, view);
};
window.createCellEditor = (parent, path, text) => {
  createView(parent, window.editors.get(path)!.state.field(editorInfoField) as MarkdownView, text);
};

class CodeBlockFlairWidget extends WidgetType {
  constructor(private readonly label: string) {
    super();
  }

  eq(other: CodeBlockFlairWidget): boolean {
    return other.label === this.label;
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "code-block-flair";
    span.setAttribute("aria-label", "Copy");
    if (this.label) span.textContent = this.label;
    else setIcon(span, "lucide-copy");
    return span;
  }
}

function buildHeaderPreviewDecorations(view: EditorView): DecorationSet {
  const flairLabels: Record<string, string> = { python: "Python", json: "JSON" };
  const { doc, selection } = view.state;
  const lines = doc.toString().split("\n");
  const blocks = findBlocks(lines);
  const ranges: Range<Decoration>[] = [];
  for (const block of blocks) {
    const beginLine = doc.line(block.beginLine + 1);
    const endLine = doc.line(block.endLine + 1);
    const isList = /^[ \t]*[-*+] /.test(beginLine.text);
    const isQuote = /^> /.test(beginLine.text);
    for (let n = block.beginLine; n <= block.endLine; n++) {
      const line = doc.line(n + 1);
      const classes = ["HyperMD-codeblock", "HyperMD-codeblock-bg"];
      if (n === block.beginLine) classes.push("HyperMD-codeblock-begin", "HyperMD-codeblock-begin-bg");
      if (n === block.endLine) classes.push("HyperMD-codeblock-end", "HyperMD-codeblock-end-bg");
      if (isQuote) classes.push("HyperMD-quote");
      const attributes: Record<string, string> = {};
      if (isList) {
        classes.push("HyperMD-list-line");
        attributes.style = "text-indent: -24px; padding-inline-start: 24px;";
      }
      ranges.push(Decoration.line({ class: classes.join(" "), attributes }).range(line.from));
    }
    const isSelected = selection.ranges.some((range) => range.from <= endLine.to && range.to >= beginLine.from);
    if (isSelected) continue;
    const fenceStart = beginLine.from + block.fence.prefix.length;
    const endStart = endLine.from + block.fence.prefix.length;
    if (fenceStart < beginLine.to) ranges.push(Decoration.replace({}).range(fenceStart, beginLine.to));
    const label = block.fence.language ? (flairLabels[block.fence.language] ?? block.fence.language) : "";
    ranges.push(Decoration.widget({ widget: new CodeBlockFlairWidget(label), side: 0 }).range(beginLine.to));
    if (endStart < endLine.to) ranges.push(Decoration.replace({}).range(endStart, endLine.to));
  }
  return Decoration.set(ranges, true);
}

const headerPreviewLivePlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = buildHeaderPreviewDecorations(view);
    }

    update(update: ViewUpdate): void {
      if (update.docChanged || update.selectionSet || update.viewportChanged) {
        this.decorations = buildHeaderPreviewDecorations(update.view);
      }
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

function createMockBlockPlugin(showLineNumbers: boolean): CodeExtension {
  return {
    settings: {
      showHeader: true,
      showLineNumbers,
      commands: getDefaultCommands(),
    },
    runs: new Set(),
    canRunBlocks: () => true,
    startRun: async () => undefined,
    findRun: () => undefined,
  } as unknown as CodeExtension;
}

window.createHeaderPreview = (parent, text, name, options) => {
  const info = Object.create(MarkdownView.prototype) as MarkdownView;
  Object.assign(info, { file: { path: name } });
  const plugin = createMockBlockPlugin(options?.showLineNumbers ?? false);
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: text,
      extensions: [
        obsidianMarkdown,
        editorInfoField.init(() => info),
        headerPreviewLivePlugin,
        EditorView.lineWrapping,
        editorHighlighter,
        createBlockExtensions(plugin),
      ],
    }),
  });
  Object.assign(info, { editor: { cm: view } });
  window.editors.set(name, view);
};

window.createReadingPreview = (parent, blocks) => {
  const previewView = document.createElement("div");
  previewView.className = "markdown-preview-view";
  const rendered = document.createElement("div");
  rendered.className = "markdown-rendered";
  previewView.appendChild(rendered);
  parent.appendChild(previewView);

  const lines: string[] = [];
  const lineStarts: number[] = [];
  for (const block of blocks) {
    lineStarts.push(lines.length);
    const titlePart = block.title ? ` title="${block.title}"` : "";
    lines.push(`\`\`\`${block.language}${titlePart}`, ...block.code.split("\n"), "```", "");
  }
  const fullText = lines.join("\n");
  const plugin = createMockBlockPlugin(false);

  blocks.forEach((block, index) => {
    const wrapper = document.createElement("div");
    wrapper.className = "el-pre";
    const pre = document.createElement("pre");
    const code = document.createElement("code");
    code.className = `language-${block.language}`;
    code.textContent = block.code;
    const copy = document.createElement("button");
    copy.className = "copy-code-button";
    copy.setAttribute("aria-label", "Copy");
    setIcon(copy, "lucide-copy");
    pre.append(code, copy);
    wrapper.appendChild(pre);
    rendered.appendChild(wrapper);

    const context = {
      sourcePath: "reading-preview.md",
      getSectionInfo: () => ({ text: fullText, lineStart: lineStarts[index] ?? 0, lineEnd: (lineStarts[index] ?? 0) + block.code.split("\n").length + 1 }),
    } as unknown as MarkdownPostProcessorContext;
    decorateRenderedBlocks(plugin, wrapper, context);
  });
};
