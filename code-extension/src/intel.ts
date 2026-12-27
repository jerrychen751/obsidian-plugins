import { Prec, StateEffect, StateField, type EditorState, type Extension, type Text } from "@codemirror/state";
import { Decoration, EditorView, hoverTooltip, tooltips, ViewPlugin, type DecorationSet, type Tooltip, type ViewUpdate } from "@codemirror/view";
import { editorInfoField, MarkdownView, type Editor, type TFile } from "obsidian";
import type { Finding } from "./code-intel/classify";
import { locateServer } from "./code-intel/locate";
import { createCodeIntelService, type CodeIntelService, type Note } from "./code-intel/service";
import type { Position, Range } from "./code-intel/virtual";
import { GRAMMAR_BY_FENCE, renderCode } from "./highlight";
import { parseHoverText } from "./code-intel/hover-text";
import type CodeExtension from "./main";
import { loadShellPath } from "./runner";

const showFindingsEffect = StateEffect.define<Finding[]>();

// Creates the service that starts the language servers. Desktop only: it loads Node modules, which mobile does not have.
export function startCodeIntelService(
  plugin: CodeExtension,
  onFindingsChanged: (noteId: string) => void,
  configuredPaths: { clangd: string; basedpyright: string; tsserver: string },
): CodeIntelService {
  const { settings } = plugin;
  const idleMinutes = Math.min(240, Math.max(0.001, Number.isFinite(settings.serverIdleMinutes) ? settings.serverIdleMinutes : 5));
  return createCodeIntelService({
    spawn: (require("child_process") as typeof import("child_process")).spawn,
    findServer: async (kind) => locateServer(kind, {
      configuredPaths,
      env: { ...process.env, PATH: await loadShellPath() },
      homeFolder: (require("os") as typeof import("os")).homedir(),
      platform: process.platform,
      tsserverPaths: [],
      statSync: (require("fs") as typeof import("fs")).statSync,
    }),
    idleMilliseconds: idleMinutes * 60_000,
    isPythonJoined: settings.joinPythonBlocks,
    log: (level, message) => {
      console[level === "error" ? "error" : "debug"](`Code Extension: ${message}`);
      // The other lines are what a server wrote before it ended.
      if (level === "error") plugin.showProblem(message.split("\n")[0] ?? "");
    },
    onFindingsChanged,
  });
}

function toOffsets(doc: Text, { start, end }: Range): { from: number; to: number } | null {
  const toOffset = ({ line, character }: Position): number | null => {
    if (line >= doc.lines) return null;
    const { from, length } = doc.line(line + 1);
    return character <= length ? from + character : null;
  };
  const from = toOffset(start);
  const to = toOffset(end);
  return from === null || to === null ? null : { from, to };
}

function buildDecorations({ doc }: EditorState, findings: Finding[]): DecorationSet {
  return Decoration.set(findings.flatMap((finding) => {
    const offsets = toOffsets(doc, finding.range);
    if (!offsets) return [];
    let { from, to } = offsets;
    if (from === to) {
      // A missing semicolon has a place without any text, which needs a character to be drawn on.
      const line = doc.lineAt(from);
      if (to < line.to) to++;
      else if (from > line.from) from--;
      else return [];
    }
    return [Decoration.mark({ class: `code-extension-${finding.severity}${finding.isUnknownName ? " code-extension-unknown" : ""}`, finding }).range(from, to)];
  }), true);
}

const findingsField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (value, tr) => {
    let decorations = value.map(tr.changes);
    for (const effect of tr.effects) if (effect.is(showFindingsEffect)) decorations = buildDecorations(tr.state, effect.value);
    return decorations;
  },
  provide: (field) => EditorView.decorations.from(field),
});

async function renderHover(el: HTMLElement, markdown: string): Promise<void> {
  const tags = { code: "code", strong: "strong", emphasis: "em" } as const;
  for (const block of parseHoverText(markdown)) {
    if (block.kind === "rule") {
      el.createEl("hr");
      continue;
    }
    if (block.kind === "code") {
      const code = el.createEl("pre").createEl("code", { text: block.code });
      const grammar = GRAMMAR_BY_FENCE.get(block.language);
      if (grammar) await renderCode(code, grammar, block.code);
      continue;
    }
    const line = el.createDiv({ cls: `code-extension-hover-${block.kind}` });
    if (block.kind === "item") {
      line.style.setProperty("--ce-depth", String(block.depth));
      line.dataset.marker = block.marker === "-" ? "\u2022" : block.marker;
    }
    for (const { kind, text } of block.runs) {
      if (kind === "text") line.appendText(text);
      else line.createEl(tags[kind], { text });
    }
  }
}

interface CodeIntelHost {
  // Undefined on a phone and while the feature is off.
  getService(): CodeIntelService | undefined;
  createNote(file: TFile, text: string): Promise<Note>;
}

export function createCodeIntelExtension({ getService, createNote }: CodeIntelHost) {
  const typingPauseMilliseconds = 400;
  const views = new Set<EditorView>();
  // Every editor whose note was given to the service, with the text that it had then.
  const checked = new Map<EditorView, { path: string; doc: Text | undefined }>();

  const showFindings = (path: string): void => {
    const findings = getService()?.getFindings(path) ?? [];
    for (const [view, note] of checked) {
      // After an edit, the places are those of the text before it. The check of the new text is on its way.
      if (note.path === path && note.doc === view.state.doc) view.dispatch({ effects: showFindingsEffect.of(findings) });
    }
  };

  const forget = (view: EditorView): void => {
    const path = checked.get(view)?.path;
    checked.delete(view);
    if (path !== undefined && ![...checked.values()].some((other) => other.path === path)) getService()?.removeNote(path);
  };

  // Reads the note of an editor for the service, unless the editor was closed or edited meanwhile.
  const readNote = async (view: EditorView): Promise<{ service: CodeIntelService; note: Note } | null> => {
    const { doc } = view.state;
    const info = view.state.field(editorInfoField, false);
    // A table cell that is being edited and an embedded part of a note have editors of their own, which belong to the note but have only a part of its text.
    if (!getService() || !(info instanceof MarkdownView) || !info.file || (info.editor as Editor & { cm?: EditorView }).cm !== view) return null;
    const note = await createNote(info.file, doc.toString());
    const service = getService();
    if (!service || view.state.doc !== doc || !views.has(view)) return null;
    if (checked.get(view)?.path !== note.id) forget(view);
    checked.set(view, { path: note.id, doc });
    return { service, note };
  };

  const check = async (view: EditorView): Promise<void> => {
    // In reading view the editor stays behind the page with a text that may be out of date.
    if (!view.dom.isShown()) return;
    const found = await readNote(view);
    if (!found) return;
    found.service.updateNote(found.note);
    showFindings(found.note.id);
  };

  const reportError = (error: unknown): void => console.error("Code Extension:", error);

  const readTooltip = async (view: EditorView, pos: number, side: -1 | 1): Promise<Tooltip | null> => {
    const { doc } = view.state;
    const found = await readNote(view);
    if (!found) return null;
    const line = doc.lineAt(pos);
    // The character under the mouse is the one before or after the position. clangd says nothing about the place behind a name.
    const from = Math.max(line.from, side < 0 ? pos - 1 : pos);
    const hover = await found.service.readHover(found.note, { line: line.number - 1, character: from - line.from });
    if (view.state.doc !== doc) return null;
    const findings: Finding[] = [];
    view.state.field(findingsField).between(from, from + 1, (start, end, { spec }) => {
      if (start <= from && end > from) findings.push(spec.finding as Finding);
    });
    if (!hover && findings.length === 0) return null;

    const dom = createDiv({ cls: "code-extension-hover" });
    // Leaves a margin on both sides in a narrow pane.
    dom.style.maxWidth = `min(48em, ${Math.max(120, view.scrollDOM.clientWidth - 16)}px)`;
    for (const { severity, message } of findings) dom.createDiv({ cls: `code-extension-hover-message is-${severity}`, text: message });
    if (hover) await renderHover(dom.createDiv({ cls: "code-extension-hover-body" }), hover.markdown);
    const range = hover?.range ?? findings[0]?.range;
    const offsets = range && toOffsets(doc, range);
    return { pos: offsets?.from ?? pos, end: offsets?.to ?? pos, above: true, create: () => ({ dom }) };
  };

  const extension: Extension = [
    // The outermost element of a marked name belongs to the mark, so that its underline runs on through all the colors in it.
    Prec.high(findingsField),
    hoverTooltip(readTooltip, { hideOnChange: true }),
    // Without this, a card near the edge of a pane is placed as if the pane went on up to the edge of the window, and squeezed into the space that is left.
    tooltips({ tooltipSpace: (view) => view.scrollDOM.getBoundingClientRect() }),
    ViewPlugin.fromClass(class {
      timer: number | undefined;
      // An editor that was hidden before gets its size back when it is shown, which CodeMirror tells only if the size is another one.
      resizeObserver = new ResizeObserver(() => {
        if (checked.get(this.view)?.doc !== this.view.state.doc) this.schedule(0);
      });

      constructor(private view: EditorView) {
        views.add(view);
        this.resizeObserver.observe(view.dom);
        this.schedule(0);
      }

      schedule(delayMilliseconds: number): void {
        window.clearTimeout(this.timer);
        this.timer = window.setTimeout(() => void check(this.view).catch(reportError), delayMilliseconds);
      }

      update(update: ViewUpdate): void {
        if (update.docChanged) this.schedule(typingPauseMilliseconds);
      }

      destroy(): void {
        window.clearTimeout(this.timer);
        this.resizeObserver.disconnect();
        views.delete(this.view);
        forget(this.view);
      }
    }),
  ];
  return {
    extension,
    showFindings,
    // Checks a note again whose text is the same, for what else its findings depend on.
    recheck: (path: string): void => {
      for (const [view, note] of checked) {
        // A text that was edited is checked anyway, once the reader pauses.
        if (note.path !== path || note.doc !== view.state.doc) continue;
        // A hidden editor is checked only when it is shown again, unless its text counts as checked.
        note.doc = undefined;
        check(view).catch(reportError);
      }
    },
    // Clears every open note and gives it to the service anew, after the service or what a note may use has changed.
    refresh: (): void => {
      for (const view of checked.keys()) forget(view);
      for (const view of views) {
        view.dispatch({ effects: showFindingsEffect.of([]) });
        check(view).catch(reportError);
      }
    },
  };
}
