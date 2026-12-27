import { MapMode, RangeSetBuilder, StateEffect, StateField, type ChangeDesc, type ChangeSpec, type EditorState } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { editorInfoField, setIcon, type MarkdownPostProcessorContext } from "obsidian";
import { buildCommentEdits, findBlock, findBlocks, OUTPUT_LANGUAGE, type Block, type LineEdit } from "./fence";
import { findRunGrammar, GRAMMAR_BY_FENCE } from "./highlight";
import type CodeExtension from "./main";
import type { RunRecord } from "./main";
import { canRun } from "./runner";

// Reading view.

export function decorateRenderedBlocks(plugin: CodeExtension, el: HTMLElement, context: MarkdownPostProcessorContext): void {
  for (const code of el.querySelectorAll<HTMLElement>("pre > code[class*='language-']")) {
    const pre = code.parentElement;
    if (!pre || pre.dataset.codeExtension) continue;
    pre.dataset.codeExtension = "1";
    const language = [...code.classList].find((name) => name.startsWith("language-"))?.slice("language-".length).toLowerCase() ?? "";
    if (language === OUTPUT_LANGUAGE) {
      pre.addClass("code-extension-saved-output");
      continue;
    }
    const text = code.textContent ?? "";
    const section = context.getSectionInfo(el);
    const block = section ? findBlock(section.text.split(/\r?\n/), text, section.lineStart) : null;
    pre.toggleClass("code-extension-numbered", plugin.settings.showLineNumbers);

    if (plugin.settings.showHeader && block?.fence.title) pre.prepend(createDiv({ cls: "code-extension-title", text: block.fence.title }));
    if (plugin.canRunBlocks() && canRun(plugin.settings.commands, findRunGrammar(language))) {
      const run = pre.createEl("button", { cls: "code-extension-icon code-extension-run", attr: { "aria-label": "Run" } });
      setIcon(run, "play");
      run.addEventListener("click", () => {
        void plugin.startRun(context.sourcePath, text, block?.beginLine ?? 0).then((record) => {
          if (!record) return;
          // A second click on a block that is still running gets the same run back, whose view is already here.
          if (pre.nextElementSibling?.hasClass("code-extension-output")) pre.nextElementSibling.remove();
          pre.after(record.panel.createView());
        });
      });
    }
    // Obsidian draws this section again whenever the note changes, so a run in progress gets its panel back.
    const record = block && plugin.findRun(context.sourcePath, block.beginLine);
    if (record) pre.after(record.panel.createView());
  }
}

// Editor (live preview and source mode).

export const refreshBlocksEffect = StateEffect.define<null>();

function readLines(state: EditorState): string[] {
  return state.doc.toString().split("\n");
}

// The block whose code lines hold the whole selection, or null when the selection touches anything else.
function findBlockAtSelection(state: EditorState): { block: Block; firstLine: number; lastLine: number } | null {
  const range = state.selection.main;
  if (state.readOnly || state.selection.ranges.length > 1) return null;
  const firstLine = state.doc.lineAt(range.from).number - 1;
  let lastLine = state.doc.lineAt(range.to).number - 1;
  // A selection that ends at the start of a line does not include that line.
  if (lastLine > firstLine && state.doc.lineAt(range.to).from === range.to) lastLine--;
  const block = findBlocks(readLines(state)).find((each) => each.beginLine < firstLine && lastLine < each.endLine);
  return block ? { block, firstLine, lastLine } : null;
}

function editSelectedLines(view: EditorView, block: Block, firstLine: number, lastLine: number, buildEdits: (lines: string[]) => (LineEdit | null)[]): void {
  const lines = readLines(view.state).slice(firstLine, lastLine + 1);
  // In a callout or a list every code line repeats the fence's prefix, which is not code and stays where it is.
  const offsets = lines.map((line) => Math.min(/^[\s>]*/.exec(line)?.[0].length ?? 0, block.fence.prefix.length));
  const changes: ChangeSpec[] = [];
  buildEdits(lines.map((line, i) => line.slice(offsets[i]))).forEach((edit, i) => {
    if (!edit) return;
    const from = view.state.doc.line(firstLine + i + 1).from + (offsets[i] ?? 0) + edit.at;
    changes.push({ from, to: from + edit.remove, insert: edit.insert });
  });
  view.dispatch({ changes, userEvent: "input" });
}

// Tab and Shift+Tab. Returning false hands the key back to Obsidian.
export function indentCodeLines(plugin: CodeExtension, view: EditorView, isDedent: boolean): boolean {
  if (!plugin.settings.indentWithTabKey) return false;
  const found = findBlockAtSelection(view.state);
  if (!found) return false;
  const unit = plugin.settings.useTabs ? "\t" : " ".repeat(plugin.settings.indentSize);
  const range = view.state.selection.main;
  // With nothing selected, Tab inserts at the cursor, as an editor does in the middle of a line.
  if (range.empty && !isDedent) {
    // A cursor inside the "> " of a callout line moves past it first, or the indent would break the quote.
    const line = view.state.doc.lineAt(range.head);
    const at = Math.max(range.head, line.from + Math.min(/^[\s>]*/.exec(line.text)?.[0].length ?? 0, found.block.fence.prefix.length));
    view.dispatch({ changes: { from: at, insert: unit }, selection: { anchor: at + unit.length }, userEvent: "input" });
    return true;
  }
  editSelectedLines(view, found.block, found.firstLine, found.lastLine, (lines) => lines.map((line) => {
    if (!isDedent) return line.trim() === "" ? null : { at: 0, remove: 0, insert: unit };
    if (line.startsWith("\t")) return { at: 0, remove: 1, insert: "" };
    const lead = /^ */.exec(line)?.[0].length ?? 0;
    const remove = Math.min(lead, unit === "\t" ? 4 : unit.length);
    return remove > 0 ? { at: 0, remove, insert: "" } : null;
  }));
  return true;
}

export function toggleCodeComment(view: EditorView): boolean {
  const found = findBlockAtSelection(view.state);
  if (!found) return false;
  const markers: Record<string, string> = {
    python: "#", shellscript: "#", yaml: "#", toml: "#", make: "#", docker: "#", powershell: "#", ini: ";",
    sql: "--", lua: "--", latex: "%", tex: "%", r: "#",
    c: "//", glsl: "//", cpp: "//", csharp: "//", go: "//", java: "//", javascript: "//", jsonc: "//", jsx: "//", kotlin: "//",
    rust: "//", scss: "//", swift: "//", tsx: "//", typescript: "//",
  };
  // CSS, HTML and the like have no line comment, so there the key goes back to Obsidian.
  const marker = markers[GRAMMAR_BY_FENCE.get(found.block.fence.language) ?? ""];
  if (!marker) return false;
  editSelectedLines(view, found.block, found.firstLine, found.lastLine, (lines) => buildCommentEdits(lines, marker));
  return true;
}

class RunButtonWidget extends WidgetType {
  constructor(private plugin: CodeExtension, private path: string, private block: Block) {
    super();
  }

  eq(other: RunButtonWidget): boolean {
    return other.path === this.path && other.block.code === this.block.code && other.block.beginLine === this.block.beginLine;
  }

  toDOM(): HTMLElement {
    const button = createEl("button", { cls: "code-extension-icon code-extension-run", attr: { "aria-label": "Run" } });
    setIcon(button, "play");
    // mousedown would otherwise move the cursor into the fence line before the click arrives.
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", () => void this.plugin.startRun(this.path, this.block.code, this.block.beginLine));
    return button;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

function buildLineDecorations(plugin: CodeExtension, view: EditorView): DecorationSet {
  const { settings } = plugin;
  const isRunShown = plugin.canRunBlocks();
  if (!settings.showLineNumbers && !isRunShown) return Decoration.none;
  const { state } = view;
  const path = state.field(editorInfoField, false)?.file?.path;
  const builder = new RangeSetBuilder<Decoration>();
  const first = state.doc.lineAt(view.viewport.from).number - 1;
  const last = state.doc.lineAt(view.viewport.to).number - 1;
  for (const block of findBlocks(readLines(state))) {
    if (block.endLine < first || block.beginLine > last || block.fence.language === OUTPUT_LANGUAGE) continue;
    if (isRunShown && path && block.beginLine >= first && canRun(settings.commands, findRunGrammar(block.fence.language))) {
      builder.add(state.doc.line(block.beginLine + 1).to, state.doc.line(block.beginLine + 1).to,
        Decoration.widget({ widget: new RunButtonWidget(plugin, path, block), side: 1 }));
    }
    if (!settings.showLineNumbers) continue;
    for (let n = Math.max(block.beginLine + 1, first); n < block.endLine && n <= last; n++) {
      const from = state.doc.line(n + 1).from;
      builder.add(from, from, Decoration.line({ class: "code-extension-numbered", attributes: { "data-code-extension-line": String(n - block.beginLine) } }));
    }
  }
  return builder.finish();
}

class OutputWidget extends WidgetType {
  constructor(private record: RunRecord) {
    super();
  }

  eq(other: OutputWidget): boolean {
    return other.record === this.record;
  }

  toDOM(): HTMLElement {
    return this.record.panel.createView();
  }

  destroy(dom: HTMLElement): void {
    this.record.panel.dropView(dom);
  }

  ignoreEvent(): boolean {
    return true;
  }
}

// Where each run's opening fence starts in one editor, and the output panels drawn from that.
interface TrackedRuns {
  starts: Map<RunRecord, number>;
  decorations: DecorationSet;
}

// earlier holds this editor's positions before the change being applied.
function trackRuns(plugin: CodeExtension, state: EditorState, earlier?: { starts: Map<RunRecord, number>; changes: ChangeDesc }): TrackedRuns {
  const path = state.field(editorInfoField, false)?.file?.path;
  const records = [...plugin.runs].filter((record) => record.notePath === path);
  const starts = new Map<RunRecord, number>();
  if (records.length === 0) return { starts, decorations: Decoration.none };
  const lines = readLines(state);
  const blocks = findBlocks(lines).filter((block) => block.fence.language !== OUTPUT_LANGUAGE);
  const builder = new RangeSetBuilder<Decoration>();
  const placed: { block: Block; record: RunRecord }[] = [];
  for (const record of records) {
    let block: Block | undefined;
    if (record.lineText?.eq(state.doc)) {
      // Obsidian copies an edit into a second editor on the note as one replacement over every line that changed,
      // and a fence inside it loses its position. The editor the edit was typed in has already placed the run in this same text.
      block = blocks.find((each) => each.beginLine === record.line);
    } else {
      const known = earlier?.starts.get(record);
      // null when the fence itself was deleted or replaced.
      const mapped = known === undefined ? null : earlier!.changes.mapPos(known, 1, MapMode.TrackAfter);
      if (mapped !== null) block = blocks.find((each) => each.beginLine === state.doc.lineAt(mapped).number - 1);
      // With the position lost, or in an editor that has not seen the run yet, the block is found by its code.
      // That brings the run back after an undo and lets it follow a block that was cut and pasted.
      block ??= findBlock(lines, record.code, record.line) ?? undefined;
      // Only an edit moves the record. An editor hidden behind a reading view never gets one and holds old text.
      if (earlier?.changes.empty === false) {
        // -1 while the block is gone, so the run cannot pass to whatever block takes over its old line.
        record.line = block?.beginLine ?? -1;
        record.code = block?.code ?? record.code;
        record.lineText = state.doc;
      }
    }
    if (block) placed.push({ block, record });
  }
  for (const { block, record } of placed.sort((a, b) => a.block.beginLine - b.block.beginLine)) {
    starts.set(record, state.doc.line(block.beginLine + 1).from);
    const at = state.doc.line(block.endLine + 1).to;
    builder.add(at, at, Decoration.widget({ widget: new OutputWidget(record), block: true, side: 1 }));
  }
  return { starts, decorations: builder.finish() };
}

export function createBlockExtensions(plugin: CodeExtension) {
  return [
    ViewPlugin.fromClass(
      class {
        decorations: DecorationSet;

        constructor(view: EditorView) {
          this.decorations = buildLineDecorations(plugin, view);
        }

        update(update: ViewUpdate): void {
          const isRefresh = update.transactions.some((tr) => tr.effects.some((effect) => effect.is(refreshBlocksEffect)));
          if (update.docChanged || update.viewportChanged || isRefresh) this.decorations = buildLineDecorations(plugin, update.view);
        }
      },
      { decorations: (value) => value.decorations },
    ),
    // CodeMirror accepts a widget that takes its own lines only from a state field, never from a view plugin.
    StateField.define<TrackedRuns>({
      create: (state) => trackRuns(plugin, state),
      update: (value, tr) =>
        tr.docChanged || tr.effects.some((effect) => effect.is(refreshBlocksEffect)) ? trackRuns(plugin, tr.state, { starts: value.starts, changes: tr.changes }) : value,
      provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
    }),
  ];
}
