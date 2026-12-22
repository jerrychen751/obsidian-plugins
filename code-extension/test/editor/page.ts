// Runs in the browser: an editor as Obsidian sets it up, with the parts of the plugin that check code. The language servers run in Node.js, behind functions that the test adds to the page.
import { StreamLanguage } from "@codemirror/language";
import { EditorState, RangeSetBuilder } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { editorInfoField, MarkdownView } from "obsidian";
import type { Finding } from "../../src/code-intel/classify";
import type { CodeIntelService, Note } from "../../src/code-intel/service";
import { editorHighlighter } from "../../src/highlight";
import { createCodeIntelExtension } from "../../src/intel";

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
    if (isFence || isInBlock) builder.add(line.from, line.from, Decoration.line({ class: `HyperMD-codeblock HyperMD-codeblock-bg${isFence ? ` HyperMD-codeblock-${isInBlock ? "end" : "begin"}` : ""}` }));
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
