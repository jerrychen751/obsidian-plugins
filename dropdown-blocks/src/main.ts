import {
  EditorSelection,
  EditorState,
  MapMode,
  Prec,
  RangeSet,
  RangeValue,
  StateEffect,
  StateField,
  type Extension,
  type Range,
  type Text,
  type Transaction,
} from "@codemirror/state";
import { Decoration, EditorView, WidgetType, keymap, type DecorationSet } from "@codemirror/view";
import { editorLivePreviewField, Plugin, type Editor, type MarkdownFileInfo, type MarkdownView, type Menu } from "obsidian";
import {
  buildInsertEmptyEdit,
  buildTurnLineEdit,
  buildUnwrapEdit,
  buildWrapSelectionEdit,
  findDropdownAtLine,
  findDropdowns,
  OPEN_MARKER,
  type DropdownBlock,
  type LineRangeEdit,
} from "./parse";

const toggleDropdownEffect = StateEffect.define<number>();
const setDropdownOpenEffect = StateEffect.define<{ markerStart: number; open: boolean }>();
const setAllDropdownsEffect = StateEffect.define<boolean>();

class AtomicRange extends RangeValue {}
const ATOMIC_RANGE = new AtomicRange();

interface ResolvedBlock {
  block: DropdownBlock;
  openFrom: number;
  openTo: number;
  titleEnd: number;
  closeFrom: number;
  closeTo: number;
}

interface DropdownState {
  blocks: DropdownBlock[];
  // Character offset of openLine.from + titleEndCol for each expanded dropdown.
  expanded: Set<number>;
  decorations: DecorationSet;
  atomic: RangeSet<RangeValue>;
  isLive: boolean;
}

function resolveBlocks(doc: Text, blocks: DropdownBlock[]): ResolvedBlock[] {
  const resolved: ResolvedBlock[] = [];
  for (const block of blocks) {
    if (block.openLine + 1 > doc.lines || block.closeLine + 1 > doc.lines) continue;
    const open = doc.line(block.openLine + 1);
    const close = doc.line(block.closeLine + 1);
    resolved.push({
      block,
      openFrom: open.from,
      openTo: open.to,
      titleEnd: open.from + block.titleEndCol,
      closeFrom: close.from,
      closeTo: close.to,
    });
  }
  return resolved;
}

function isLineHidden(lineIdx: number, resolved: ResolvedBlock[], expanded: Set<number>): boolean {
  for (const item of resolved) {
    const isOpen = expanded.has(item.titleEnd);
    if (!isOpen && lineIdx > item.block.openLine && lineIdx <= item.block.closeLine) return true;
    if (isOpen && lineIdx === item.block.closeLine) return true;
  }
  return false;
}

// Finds the nearest visible cursor position scanning from startLineIdx in direction (-1 up, 1 down).
function findNearestVisiblePos(
  doc: Text,
  resolved: ResolvedBlock[],
  expanded: Set<number>,
  startLineIdx: number,
  direction: 1 | -1,
  col: number | "end",
): number | undefined {
  for (let lineIdx = startLineIdx; lineIdx >= 0 && lineIdx < doc.lines; lineIdx += direction) {
    if (isLineHidden(lineIdx, resolved, expanded)) continue;
    const line = doc.line(lineIdx + 1);
    const openItem = resolved.find((item) => item.block.openLine === lineIdx);
    const maxCol = openItem ? openItem.block.titleEndCol : line.length;
    const targetCol = col === "end" ? maxCol : Math.min(col, maxCol);
    return line.from + targetCol;
  }
  return undefined;
}

// Moves the cursor out of a block that is about to collapse so hidden text is not edited blindly.
function dispatchToggle(view: EditorView, markerStart: number): void {
  const fieldState = view.state.field(dropdownStateField, false);
  const effects = [toggleDropdownEffect.of(markerStart)];
  if (!fieldState || !fieldState.expanded.has(markerStart)) {
    view.dispatch({ effects });
    return;
  }
  const item = resolveBlocks(view.state.doc, fieldState.blocks).find((entry) => entry.titleEnd === markerStart);
  const head = view.state.selection.main.head;
  if (item && head > item.titleEnd && head <= item.closeTo) {
    view.dispatch({ effects, selection: EditorSelection.cursor(item.titleEnd) });
  } else {
    view.dispatch({ effects });
  }
}

class ChevronWidget extends WidgetType {
  constructor(private readonly markerStart: number, private readonly isOpen: boolean) {
    super();
  }

  eq(other: ChevronWidget): boolean {
    return this.markerStart === other.markerStart && this.isOpen === other.isOpen;
  }

  toDOM(view: EditorView): HTMLElement {
    const button = document.createElement("span");
    button.className = "dropdown-chevron";
    button.setAttribute("role", "button");
    button.setAttribute("aria-label", this.isOpen ? "Collapse dropdown" : "Expand dropdown");
    button.setAttribute("aria-expanded", String(this.isOpen));
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", "m6 9 6 6 6-6");
    svg.appendChild(path);
    button.appendChild(svg);
    button.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
      dispatchToggle(view, this.markerStart);
    });
    return button;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

class EndSpacerWidget extends WidgetType {
  eq(): boolean {
    return true;
  }

  toDOM(): HTMLElement {
    const el = document.createElement("div");
    el.className = "dropdown-end-spacer";
    el.setAttribute("aria-hidden", "true");
    return el;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

function isLivePreviewActive(state: EditorState): boolean {
  return state.field(editorLivePreviewField, false) ?? true;
}

function buildVisualState(doc: Text, blocks: DropdownBlock[], expanded: Set<number>, isLive: boolean): {
  decorations: DecorationSet;
  atomic: RangeSet<RangeValue>;
} {
  if (!isLive || blocks.length === 0) {
    return { decorations: Decoration.none, atomic: RangeSet.empty };
  }

  const resolved = resolveBlocks(doc, blocks);
  const decoRanges: Array<Range<Decoration>> = [];
  const atomicRanges: Array<Range<RangeValue>> = [];
  // Highest closeLine of any collapsed ancestor so nested blocks inside it stay hidden.
  let hiddenUntilLine: number | undefined;
  // Map body line number (1-based) to deepest expanded dropdown depth so nested lines inherit the innermost guide.
  const bodyDepthByLine = new Map<number, number>();
  const openBlockLines = new Set<number>();
  const closeBlockLines = new Set<number>();

  for (const item of resolved) {
    if (hiddenUntilLine !== undefined && item.block.openLine <= hiddenUntilLine) continue;
    const isOpen = expanded.has(item.titleEnd);
    const isEmptyTitle = item.block.titleEndCol === 0;
    const titleClasses = `dropdown-title-line ${isOpen ? "is-open" : "is-collapsed"}${isEmptyTitle ? " is-empty-title" : ""}`;

    openBlockLines.add(item.block.openLine + 1);
    decoRanges.push(
      Decoration.line({
        attributes: { class: titleClasses, style: `--dropdown-depth: ${item.block.depth}` },
      }).range(item.openFrom),
    );
    decoRanges.push(
      Decoration.widget({
        widget: new ChevronWidget(item.titleEnd, isOpen),
        side: -1,
      }).range(item.openFrom),
    );

    if (!isOpen) {
      decoRanges.push(Decoration.replace({}).range(item.titleEnd, item.closeTo));
      atomicRanges.push(ATOMIC_RANGE.range(item.titleEnd, item.closeTo));
      hiddenUntilLine = item.block.closeLine;
      continue;
    }

    if (item.titleEnd < item.openTo) {
      decoRanges.push(Decoration.replace({}).range(item.titleEnd, item.openTo));
      atomicRanges.push(ATOMIC_RANGE.range(item.titleEnd, item.openTo));
    }
    closeBlockLines.add(item.block.closeLine + 1);
    decoRanges.push(Decoration.replace({ widget: new EndSpacerWidget(), block: true }).range(item.closeFrom, item.closeTo));
    atomicRanges.push(ATOMIC_RANGE.range(item.closeFrom, item.closeTo));

    for (let lineNum = item.block.openLine + 2; lineNum <= item.block.closeLine; lineNum++) {
      bodyDepthByLine.set(lineNum, item.block.depth);
    }
  }

  for (const [lineNum, depth] of bodyDepthByLine) {
    if (openBlockLines.has(lineNum) || closeBlockLines.has(lineNum)) continue;
    const line = doc.line(lineNum);
    decoRanges.push(
      Decoration.line({
        attributes: { class: "dropdown-body-line", style: `--dropdown-depth: ${depth}` },
      }).range(line.from),
    );
  }

  return {
    decorations: Decoration.set(decoRanges, true),
    atomic: RangeSet.of(atomicRanges, true),
  };
}

const dropdownStateField = StateField.define<DropdownState>({
  create(state): DropdownState {
    const blocks = findDropdowns(state.doc.toString().split("\n"));
    const expanded = new Set<number>();
    const isLive = isLivePreviewActive(state);
    const { decorations, atomic } = buildVisualState(state.doc, blocks, expanded, isLive);
    return { blocks, expanded, decorations, atomic, isLive };
  },

  update(value, tr): DropdownState {
    const isLive = isLivePreviewActive(tr.state);
    const blocks = tr.docChanged ? findDropdowns(tr.newDoc.toString().split("\n")) : value.blocks;
    const resolved = resolveBlocks(tr.newDoc, blocks);
    const validMarkers = new Set(resolved.map((item) => item.titleEnd));

    let expandedChanged = false;
    let expanded = value.expanded;

    if (tr.docChanged) {
      const mapped = new Set<number>();
      for (const oldPos of value.expanded) {
        const nextPos = tr.changes.mapPos(oldPos, 1, MapMode.TrackDel);
        if (nextPos === null) continue;
        // Typing at the end of a title inserts before the marker, so match by open line when offsets shift.
        if (validMarkers.has(nextPos)) {
          mapped.add(nextPos);
        } else {
          const lineIdx = tr.newDoc.lineAt(nextPos).number - 1;
          const match = resolved.find((item) => item.block.openLine === lineIdx);
          if (match) mapped.add(match.titleEnd);
        }
      }
      expanded = mapped;
      expandedChanged = true;
    }

    for (const effect of tr.effects) {
      if (effect.is(toggleDropdownEffect)) {
        if (!expandedChanged) expanded = new Set(expanded);
        expandedChanged = true;
        if (expanded.has(effect.value)) expanded.delete(effect.value);
        else if (validMarkers.has(effect.value)) expanded.add(effect.value);
      } else if (effect.is(setDropdownOpenEffect)) {
        if (!expandedChanged) expanded = new Set(expanded);
        expandedChanged = true;
        if (effect.value.open && validMarkers.has(effect.value.markerStart)) expanded.add(effect.value.markerStart);
        else expanded.delete(effect.value.markerStart);
      } else if (effect.is(setAllDropdownsEffect)) {
        expanded = effect.value ? new Set(validMarkers) : new Set<number>();
        expandedChanged = true;
      }
    }

    // Auto-expand when a jump (such as search or link navigation) puts the cursor strictly inside a collapsed body.
    if (isLive && tr.selection) {
      for (const range of tr.selection.ranges) {
        for (const item of resolved) {
          if (item.openTo < range.head && range.head < item.closeFrom && !expanded.has(item.titleEnd)) {
            if (!expandedChanged) expanded = new Set(expanded);
            expandedChanged = true;
            expanded.add(item.titleEnd);
          }
        }
      }
    }

    if (!tr.docChanged && !expandedChanged && isLive === value.isLive) return value;

    const { decorations, atomic } = buildVisualState(tr.newDoc, blocks, expanded, isLive);
    return { blocks, expanded, decorations, atomic, isLive };
  },

  provide(field) {
    return [
      EditorView.decorations.from(field, (value) => value.decorations),
      EditorView.atomicRanges.of((view) => view.state.field(field).atomic),
    ];
  },
});

// Keeps single-cursor selections out of hidden opener suffixes and expanded closer spacer lines.
const clampHiddenMarkerSelection = EditorState.transactionFilter.of((tr: Transaction) => {
  if (tr.docChanged || !tr.selection || !isLivePreviewActive(tr.startState)) return tr;
  if (tr.selection.ranges.length !== 1 || !tr.selection.main.empty) return tr;
  const fieldState = tr.startState.field(dropdownStateField, false);
  if (!fieldState || fieldState.blocks.length === 0) return tr;

  const doc = tr.startState.doc;
  const head = tr.selection.main.head;
  const oldHead = tr.startState.selection.main.head;
  const resolved = resolveBlocks(doc, fieldState.blocks);

  for (const item of resolved) {
    if (head > item.titleEnd && head <= item.openTo) {
      return [tr, { selection: EditorSelection.cursor(item.titleEnd) }];
    }
    if (head >= item.closeFrom && head <= item.closeTo && fieldState.expanded.has(item.titleEnd)) {
      const direction: 1 | -1 = head >= oldHead ? 1 : -1;
      const primary = findNearestVisiblePos(doc, resolved, fieldState.expanded, item.block.closeLine + direction, direction, direction === 1 ? 0 : "end");
      const fallback = findNearestVisiblePos(doc, resolved, fieldState.expanded, item.block.closeLine - direction, (direction * -1) as 1 | -1, direction === 1 ? "end" : 0);
      const target = primary ?? fallback ?? item.titleEnd;
      return [tr, { selection: EditorSelection.cursor(target) }];
    }
  }
  return tr;
});

function getResolvedBlocks(state: EditorState): { resolved: ResolvedBlock[]; expanded: Set<number> } | undefined {
  if (!isLivePreviewActive(state)) return undefined;
  const fieldState = state.field(dropdownStateField, false);
  if (!fieldState || fieldState.blocks.length === 0) return undefined;
  return { resolved: resolveBlocks(state.doc, fieldState.blocks), expanded: fieldState.expanded };
}

function handleEnterKey(view: EditorView): boolean {
  const { state } = view;
  const range = state.selection.main;
  if (state.readOnly || state.selection.ranges.length > 1 || !range.empty) return false;
  const ctx = getResolvedBlocks(state);
  if (!ctx) return false;

  const line = state.doc.lineAt(range.head);
  const item = ctx.resolved.find((entry) => entry.block.openLine === line.number - 1);
  if (!item) return false;

  const splitAt = Math.min(range.head, item.titleEnd);
  const tail = state.doc.sliceString(splitAt, item.titleEnd);
  const insert = `${OPEN_MARKER}\n${tail}`;
  const nextCursor = splitAt + OPEN_MARKER.length + 1;
  view.dispatch({
    changes: { from: splitAt, to: item.openTo, insert },
    selection: EditorSelection.cursor(nextCursor),
    effects: setDropdownOpenEffect.of({ markerStart: splitAt, open: true }),
    scrollIntoView: true,
    userEvent: "input",
  });
  return true;
}

function handleBackspaceKey(view: EditorView): boolean {
  const { state } = view;
  const range = state.selection.main;
  if (state.readOnly || state.selection.ranges.length > 1 || !range.empty) return false;
  const ctx = getResolvedBlocks(state);
  if (!ctx) return false;

  const doc = state.doc;
  const line = doc.lineAt(range.head);
  const lineIdx = line.number - 1;

  // Backspace at the start of an empty dropdown removes the whole empty wrapper cleanly.
  const openItem = ctx.resolved.find((entry) => entry.block.openLine === lineIdx);
  if (openItem && range.head === openItem.openFrom && openItem.block.titleEndCol === 0) {
    const bodyText = doc.sliceString(openItem.openTo + 1, openItem.closeFrom).trim();
    if (bodyText === "") {
      view.dispatch({
        changes: { from: openItem.openFrom, to: openItem.closeTo, insert: "" },
        selection: EditorSelection.cursor(openItem.openFrom),
        userEvent: "delete.backward",
      });
      return true;
    }
  }

  // Prevent Backspace from eating the hidden opener marker from the first body line.
  const firstBodyParent = ctx.resolved.find((entry) => entry.block.openLine + 1 === lineIdx && ctx.expanded.has(entry.titleEnd));
  if (firstBodyParent && range.head === line.from) {
    if (line.text === "" && firstBodyParent.block.closeLine - firstBodyParent.block.openLine > 2) {
      view.dispatch({
        changes: { from: line.from, to: line.to + 1, insert: "" },
        selection: EditorSelection.cursor(line.from),
        userEvent: "delete.backward",
      });
    }
    return true;
  }

  // Prevent Backspace on the line directly below a dropdown from corrupting the hidden closer line.
  const aboveItem = ctx.resolved.find((entry) => entry.block.closeLine + 1 === lineIdx);
  if (aboveItem && range.head === line.from) {
    if (line.text === "" && line.to < doc.length) {
      view.dispatch({
        changes: { from: line.from, to: line.to + 1, insert: "" },
        selection: EditorSelection.cursor(line.from),
        userEvent: "delete.backward",
      });
    } else if (line.text === "" && line.from > 0) {
      const target = findNearestVisiblePos(doc, ctx.resolved, ctx.expanded, aboveItem.block.closeLine - 1, -1, "end") ?? 0;
      view.dispatch({
        changes: { from: line.from - 1, to: line.to, insert: "" },
        selection: EditorSelection.cursor(target),
        userEvent: "delete.backward",
      });
    }
    return true;
  }
  return false;
}

function handleDeleteKey(view: EditorView): boolean {
  const { state } = view;
  const range = state.selection.main;
  if (state.readOnly || state.selection.ranges.length > 1 || !range.empty) return false;
  const ctx = getResolvedBlocks(state);
  if (!ctx) return false;

  for (const item of ctx.resolved) {
    if (range.head === item.titleEnd) return true;
    if (ctx.expanded.has(item.titleEnd) && item.block.closeLine > item.block.openLine + 1 && range.head === item.closeFrom - 1) return true;
  }
  return false;
}

function handleArrowRight(view: EditorView): boolean {
  const { state } = view;
  const range = state.selection.main;
  if (state.selection.ranges.length > 1 || !range.empty) return false;
  const ctx = getResolvedBlocks(state);
  if (!ctx) return false;

  const doc = state.doc;
  const lineIdx = doc.lineAt(range.head).number - 1;
  const line = doc.line(lineIdx + 1);
  const openItem = ctx.resolved.find((entry) => entry.block.openLine === lineIdx);
  const atVisualLineEnd = openItem ? range.head === openItem.titleEnd : range.head === line.to;
  if (!atVisualLineEnd) return false;

  const nextLineIdx = lineIdx + 1;
  if (!openItem && (nextLineIdx >= doc.lines || !isLineHidden(nextLineIdx, ctx.resolved, ctx.expanded))) return false;
  const target = findNearestVisiblePos(doc, ctx.resolved, ctx.expanded, nextLineIdx, 1, 0);
  if (target === undefined) return true;
  view.dispatch({ selection: EditorSelection.cursor(target), scrollIntoView: true });
  return true;
}

function handleArrowLeft(view: EditorView): boolean {
  const { state } = view;
  const range = state.selection.main;
  if (state.selection.ranges.length > 1 || !range.empty) return false;
  const ctx = getResolvedBlocks(state);
  if (!ctx) return false;

  const doc = state.doc;
  const line = doc.lineAt(range.head);
  const lineIdx = line.number - 1;
  if (range.head !== line.from || lineIdx === 0) return false;

  const prevLineIdx = lineIdx - 1;
  const prevIsOpener = ctx.resolved.some((entry) => entry.block.openLine === prevLineIdx);
  if (!prevIsOpener && !isLineHidden(prevLineIdx, ctx.resolved, ctx.expanded)) return false;
  const target = findNearestVisiblePos(doc, ctx.resolved, ctx.expanded, prevLineIdx, -1, "end");
  if (target === undefined) return true;
  view.dispatch({ selection: EditorSelection.cursor(target), scrollIntoView: true });
  return true;
}

function handleArrowDown(view: EditorView): boolean {
  const { state } = view;
  const range = state.selection.main;
  if (state.selection.ranges.length > 1 || !range.empty) return false;
  const ctx = getResolvedBlocks(state);
  if (!ctx) return false;

  const doc = state.doc;
  const line = doc.lineAt(range.head);
  const lineIdx = line.number - 1;
  if (lineIdx + 1 >= doc.lines || !isLineHidden(lineIdx + 1, ctx.resolved, ctx.expanded)) return false;

  const col = range.head - line.from;
  const target = findNearestVisiblePos(doc, ctx.resolved, ctx.expanded, lineIdx + 1, 1, col);
  if (target === undefined) return true;
  view.dispatch({ selection: EditorSelection.cursor(target), scrollIntoView: true });
  return true;
}

function handleArrowUp(view: EditorView): boolean {
  const { state } = view;
  const range = state.selection.main;
  if (state.selection.ranges.length > 1 || !range.empty) return false;
  const ctx = getResolvedBlocks(state);
  if (!ctx) return false;

  const doc = state.doc;
  const line = doc.lineAt(range.head);
  const lineIdx = line.number - 1;
  if (lineIdx === 0 || !isLineHidden(lineIdx - 1, ctx.resolved, ctx.expanded)) return false;

  const col = range.head - line.from;
  const target = findNearestVisiblePos(doc, ctx.resolved, ctx.expanded, lineIdx - 1, -1, col);
  if (target === undefined) return true;
  view.dispatch({ selection: EditorSelection.cursor(target), scrollIntoView: true });
  return true;
}

function handleLineEnd(view: EditorView): boolean {
  const { state } = view;
  const range = state.selection.main;
  if (state.selection.ranges.length > 1 || !range.empty) return false;
  const ctx = getResolvedBlocks(state);
  if (!ctx) return false;

  const line = state.doc.lineAt(range.head);
  const item = ctx.resolved.find((entry) => entry.block.openLine === line.number - 1);
  if (!item) return false;
  view.dispatch({ selection: EditorSelection.cursor(item.titleEnd), scrollIntoView: true });
  return true;
}

function createDropdownExtension(): Extension {
  return [
    dropdownStateField,
    clampHiddenMarkerSelection,
    Prec.high(
      keymap.of([
        { key: "Enter", run: handleEnterKey },
        { key: "Backspace", run: handleBackspaceKey },
        { key: "Delete", run: handleDeleteKey },
        { key: "ArrowRight", run: handleArrowRight },
        { key: "ArrowLeft", run: handleArrowLeft },
        { key: "ArrowDown", run: handleArrowDown },
        { key: "ArrowUp", run: handleArrowUp },
        { key: "End", run: handleLineEnd },
        { key: "Mod-ArrowRight", run: handleLineEnd },
      ]),
    ),
  ];
}

type EditorWithCm = Editor & { cm?: EditorView };

function applyLineEdit(editor: Editor, edit: LineRangeEdit | undefined): void {
  if (!edit) return;
  const toLineText = editor.getLine(edit.toLine);
  editor.replaceRange(
    edit.newLines.join("\n"),
    { line: edit.fromLine, ch: 0 },
    { line: edit.toLine, ch: toLineText.length },
  );
  const cm = (editor as EditorWithCm).cm;
  if (cm && edit.openMarkerLine !== undefined) {
    const doc = cm.state.doc;
    const blocks = findDropdowns(doc.toString().split("\n"));
    const created = blocks.find((block) => block.openLine === edit.openMarkerLine);
    if (created) {
      const openLine = doc.line(created.openLine + 1);
      cm.dispatch({ effects: setDropdownOpenEffect.of({ markerStart: openLine.from + created.titleEndCol, open: true }) });
    }
  }
  editor.setCursor({ line: edit.cursorLine, ch: edit.cursorCh });
  editor.focus();
}

function toggleDropdownAtCursor(editor: Editor): boolean {
  const cm = (editor as EditorWithCm).cm;
  if (!cm) return false;
  const blocks = findDropdowns(cm.state.doc.toString().split("\n"));
  const block = findDropdownAtLine(blocks, editor.getCursor().line);
  if (!block) return false;
  const openLine = cm.state.doc.line(block.openLine + 1);
  dispatchToggle(cm, openLine.from + block.titleEndCol);
  return true;
}

function setAllDropdowns(editor: Editor, open: boolean): void {
  const cm = (editor as EditorWithCm).cm;
  if (!cm) return;
  if (open) {
    cm.dispatch({ effects: setAllDropdownsEffect.of(true) });
    return;
  }
  const fieldState = cm.state.field(dropdownStateField, false);
  const head = cm.state.selection.main.head;
  const outermost = fieldState
    ? resolveBlocks(cm.state.doc, fieldState.blocks).find((item) => head > item.titleEnd && head <= item.closeTo)
    : undefined;
  if (outermost) {
    cm.dispatch({ effects: setAllDropdownsEffect.of(false), selection: EditorSelection.cursor(outermost.titleEnd) });
  } else {
    cm.dispatch({ effects: setAllDropdownsEffect.of(false) });
  }
}

export default class DropdownBlocksPlugin extends Plugin {
  onload(): void {
    this.registerEditorExtension(createDropdownExtension());

    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu: Menu, editor: Editor, _info: MarkdownView | MarkdownFileInfo) => {
        const lines = editor.getValue().split("\n");
        const blocks = findDropdowns(lines);
        const cursorLine = editor.getCursor().line;
        const currentBlock = findDropdownAtLine(blocks, cursorLine);

        if (editor.somethingSelected()) {
          const from = editor.getCursor("from");
          const to = editor.getCursor("to");
          const endLine = to.line > from.line && to.ch === 0 ? to.line - 1 : to.line;
          menu.addItem((item) =>
            item
              .setTitle("Wrap in dropdown")
              .setIcon("chevrons-down-up")
              .setSection("selection")
              .onClick(() => applyLineEdit(editor, buildWrapSelectionEdit(lines, from.line, endLine))),
          );
        } else {
          const currentLineText = lines[cursorLine] ?? "";
          const isOpenTitle = currentBlock?.openLine === cursorLine;
          if (currentLineText.trim() !== "" && !isOpenTitle) {
            menu.addItem((item) =>
              item
                .setTitle("Turn line into dropdown")
                .setIcon("chevron-right")
                .onClick(() => applyLineEdit(editor, buildTurnLineEdit(lines, cursorLine))),
            );
            menu.addItem((item) =>
              item
                .setTitle("Insert empty dropdown")
                .setIcon("list-collapse")
                .onClick(() => applyLineEdit(editor, buildInsertEmptyEdit(lines, cursorLine))),
            );
          } else {
            menu.addItem((item) =>
              item
                .setTitle("Insert dropdown")
                .setIcon("chevron-right")
                .onClick(() => applyLineEdit(editor, buildInsertEmptyEdit(lines, cursorLine))),
            );
          }
        }

        if (currentBlock) {
          menu.addItem((item) =>
            item
              .setTitle("Toggle dropdown")
              .setIcon("chevrons-up-down")
              .onClick(() => {
                toggleDropdownAtCursor(editor);
              }),
          );
          menu.addItem((item) =>
            item
              .setTitle("Unwrap dropdown")
              .setIcon("ungroup")
              .onClick(() => applyLineEdit(editor, buildUnwrapEdit(lines, currentBlock))),
          );
        }
      }),
    );

    this.addCommand({
      id: "insert-dropdown",
      name: "Insert dropdown",
      editorCallback: (editor) => {
        const lines = editor.getValue().split("\n");
        if (editor.somethingSelected()) {
          const from = editor.getCursor("from");
          const to = editor.getCursor("to");
          const endLine = to.line > from.line && to.ch === 0 ? to.line - 1 : to.line;
          applyLineEdit(editor, buildWrapSelectionEdit(lines, from.line, endLine));
          return;
        }
        const cursorLine = editor.getCursor().line;
        const blocks = findDropdowns(lines);
        const current = findDropdownAtLine(blocks, cursorLine);
        if ((lines[cursorLine] ?? "").trim() !== "" && current?.openLine !== cursorLine) {
          applyLineEdit(editor, buildTurnLineEdit(lines, cursorLine));
        } else {
          applyLineEdit(editor, buildInsertEmptyEdit(lines, cursorLine));
        }
      },
    });

    this.addCommand({
      id: "wrap-selection-in-dropdown",
      name: "Wrap selection in dropdown",
      editorCheckCallback: (checking, editor) => {
        if (!editor.somethingSelected()) return false;
        if (!checking) {
          const lines = editor.getValue().split("\n");
          const from = editor.getCursor("from");
          const to = editor.getCursor("to");
          const endLine = to.line > from.line && to.ch === 0 ? to.line - 1 : to.line;
          applyLineEdit(editor, buildWrapSelectionEdit(lines, from.line, endLine));
        }
        return true;
      },
    });

    this.addCommand({
      id: "toggle-dropdown",
      name: "Toggle dropdown",
      editorCheckCallback: (checking, editor) => {
        const blocks = findDropdowns(editor.getValue().split("\n"));
        const block = findDropdownAtLine(blocks, editor.getCursor().line);
        if (!block) return false;
        if (!checking) toggleDropdownAtCursor(editor);
        return true;
      },
    });

    this.addCommand({
      id: "unwrap-dropdown",
      name: "Unwrap dropdown",
      editorCheckCallback: (checking, editor) => {
        const lines = editor.getValue().split("\n");
        const block = findDropdownAtLine(findDropdowns(lines), editor.getCursor().line);
        if (!block) return false;
        if (!checking) applyLineEdit(editor, buildUnwrapEdit(lines, block));
        return true;
      },
    });

    this.addCommand({
      id: "collapse-all-dropdowns",
      name: "Collapse all dropdowns",
      editorCallback: (editor) => setAllDropdowns(editor, false),
    });

    this.addCommand({
      id: "expand-all-dropdowns",
      name: "Expand all dropdowns",
      editorCallback: (editor) => setAllDropdowns(editor, true),
    });
  }
}
