import { ensureSyntaxTree } from "@codemirror/language";
import {
  Annotation,
  EditorSelection,
  EditorState,
  MapMode,
  Prec,
  RangeSet,
  RangeValue,
  StateEffect,
  StateField,
  type ChangeSpec,
  type Extension,
  type Range,
  type SelectionRange,
  type StateEffectType,
  type Text,
  type Transaction,
} from "@codemirror/state";
import {
  Decoration,
  Direction,
  EditorView,
  RectangleMarker,
  ViewPlugin,
  WidgetType,
  keymap,
  layer,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import { editorLivePreviewField, Plugin, type Editor, type MarkdownFileInfo, type MarkdownView, type Menu } from "obsidian";
import {
  buildInsertEmptyEdit,
  buildTurnLineEdit,
  buildUnwrapEdit,
  buildWrapSelectionEdit,
  findDropdownAtLine,
  findDropdowns,
  isLineInsideCodeFence,
  isMarkerLine,
  OPEN_MARKER,
  type DropdownBlock,
  type LineRangeEdit,
} from "./parse";

const toggleDropdownEffect = StateEffect.define<number>();
const setDropdownOpenEffect = StateEffect.define<{ markerStart: number; open: boolean }>();
const setAllDropdownsEffect = StateEffect.define<boolean>();
const setHoveredDropdownEffect = StateEffect.define<number | undefined>();
const setEditingTitleEffect = StateEffect.define<number | undefined>();
const internalDropdownEdit = Annotation.define<boolean>();
// CodeMirror exposes scrollIntoView as an effect factory without exporting its StateEffectType.
const scrollIntoViewEffectType = (EditorView.scrollIntoView(0) as unknown as { type: StateEffectType<unknown> }).type;

const INTERACTIVE_TITLE_SELECTOR =
  ".dropdown-chevron, .dropdown-edit-btn, a, input, button, .cm-hmd-internal-link, .cm-link, .cm-url, .external-link, .cm-hashtag, .cm-footref, .task-list-item-checkbox";
const MAX_VISUAL_DEPTH = 6;

function readDocLines(doc: Text): string[] {
  const lines: string[] = [];
  const iter = doc.iterLines();
  while (!iter.next().done) lines.push(iter.value);
  return lines;
}

interface ResolvedBlock {
  block: DropdownBlock;
  openFrom: number;
  openTo: number;
  titleEnd: number;
  closeFrom: number;
  closeTo: number;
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

function isLivePreviewActive(state: EditorState): boolean {
  return state.field(editorLivePreviewField, false) ?? true;
}

function isLineHidden(lineIdx: number, resolved: ResolvedBlock[], expanded: Set<number>): boolean {
  for (const item of resolved) {
    const isOpen = expanded.has(item.titleEnd);
    if (!isOpen && lineIdx > item.block.openLine && lineIdx <= item.block.closeLine) return true;
    if (isOpen && lineIdx === item.block.closeLine) return true;
  }
  return false;
}

function hasCollapsedAncestor(item: ResolvedBlock, resolved: ResolvedBlock[], expanded: Set<number>): boolean {
  for (const candidate of resolved) {
    if (
      candidate.block.openLine < item.block.openLine &&
      item.block.openLine <= candidate.block.closeLine &&
      !expanded.has(candidate.titleEnd)
    ) {
      return true;
    }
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

function clampSelectionOutOfCollapsed(
  selection: EditorSelection,
  blocksToCollapse: ResolvedBlock[],
): { selection: EditorSelection; moved: boolean } {
  let moved = false;
  const ranges = selection.ranges.map((range) => {
    for (const item of blocksToCollapse) {
      if (range.to > item.titleEnd && range.from <= item.closeTo) {
        moved = true;
        return EditorSelection.cursor(item.titleEnd);
      }
    }
    return range;
  });
  return { selection: moved ? EditorSelection.create(ranges, selection.mainIndex) : selection, moved };
}

// Always passes selection on toggle so Obsidian's Live Preview formatter and list-indent plugin rebuild immediately.
function dispatchToggle(view: EditorView, markerStart: number): void {
  if (!isLivePreviewActive(view.state)) return;
  const fieldState = view.state.field(dropdownStateField, false);
  if (!fieldState) return;
  const item = fieldState.resolved.find((entry) => entry.titleEnd === markerStart);
  if (!item) return;

  const isCollapsing = fieldState.expanded.has(markerStart);
  if (!isCollapsing) {
    const parseTo = Math.min(view.state.doc.length, Math.max(view.viewport.to, item.closeTo + 500));
    ensureSyntaxTree(view.state, parseTo, 50);
  }

  const effects: StateEffect<unknown>[] = [toggleDropdownEffect.of(markerStart)];
  if (isCollapsing) {
    const clamped = clampSelectionOutOfCollapsed(view.state.selection, [item]);
    if (clamped.moved) effects.push(setEditingTitleEffect.of(undefined));
    view.dispatch({ effects, selection: clamped.selection });
  } else {
    view.dispatch({ effects, selection: view.state.selection });
  }
}

function enterTitleEdit(view: EditorView, markerStart: number, cursorPos: number): void {
  if (!isLivePreviewActive(view.state)) return;
  view.focus();
  view.dispatch({
    effects: setEditingTitleEffect.of(markerStart),
    selection: EditorSelection.cursor(cursorPos),
    scrollIntoView: true,
  });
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
    button.setAttribute("tabindex", "0");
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
    // Toggle on click rather than mousedown because Obsidian blocks Live Preview redraws while mousedown is active.
    button.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      dispatchToggle(view, this.markerStart);
    });
    button.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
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

class EditTitleWidget extends WidgetType {
  constructor(private readonly markerStart: number) {
    super();
  }

  eq(other: EditTitleWidget): boolean {
    return this.markerStart === other.markerStart;
  }

  toDOM(view: EditorView): HTMLElement {
    const button = document.createElement("span");
    button.className = "dropdown-edit-btn";
    button.setAttribute("role", "button");
    button.setAttribute("tabindex", "0");
    button.setAttribute("aria-label", "Edit dropdown title");
    button.setAttribute("title", "Edit title");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    const path1 = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path1.setAttribute("d", "M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z");
    const path2 = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path2.setAttribute("d", "m15 5 4 4");
    svg.appendChild(path1);
    svg.appendChild(path2);
    button.appendChild(svg);
    button.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      enterTitleEdit(view, this.markerStart, this.markerStart);
    });
    button.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      event.stopPropagation();
      enterTitleEdit(view, this.markerStart, this.markerStart);
    });
    return button;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

// Inline placeholder placed inside the marker replacement so it stays on row 1 before CodeMirror's trailing <br>.
class EmptyTitlePlaceholderWidget extends WidgetType {
  eq(): boolean {
    return true;
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "dropdown-placeholder";
    span.textContent = "Dropdown title...";
    return span;
  }

  ignoreEvent(): boolean {
    return false;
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

class AtomicRange extends RangeValue {}
const ATOMIC_RANGE = new AtomicRange();

function buildVisualState(
  doc: Text,
  blocks: DropdownBlock[],
  expanded: Set<number>,
  hovered: number | undefined,
  editingTitle: number | undefined,
  isLive: boolean,
): { decorations: DecorationSet; atomic: RangeSet<RangeValue> } {
  if (!isLive || blocks.length === 0) {
    return { decorations: Decoration.none, atomic: RangeSet.empty };
  }

  const resolved = resolveBlocks(doc, blocks);
  const decoRanges: Array<Range<Decoration>> = [];
  const atomicRanges: Array<Range<RangeValue>> = [];
  let hiddenUntilLine: number | undefined;
  const bodyDepthByLine = new Map<number, number>();
  const openBlockLines = new Set<number>();
  const closeBlockLines = new Set<number>();

  for (const item of resolved) {
    if (hiddenUntilLine !== undefined && item.block.openLine <= hiddenUntilLine) continue;
    const isOpen = expanded.has(item.titleEnd);
    const isEmptyTitle = item.block.titleEndCol === 0;
    const isEditing = editingTitle === item.titleEnd;
    const isHovered = hovered === item.titleEnd;
    const titleClasses = [
      "dropdown-title-line",
      isOpen ? "dropdown-is-open" : "dropdown-is-collapsed",
      isEditing ? "is-editing-title" : "is-click-to-toggle",
      isHovered ? "is-hovered" : "",
    ]
      .filter(Boolean)
      .join(" ");

    openBlockLines.add(item.block.openLine + 1);
    decoRanges.push(
      Decoration.line({
        attributes: { class: titleClasses, style: `--dropdown-depth: ${item.block.depth}` },
      }).range(item.openFrom),
    );
    decoRanges.push(
      Decoration.widget({
        widget: new ChevronWidget(item.titleEnd, isOpen),
        side: -2,
      }).range(item.openFrom),
    );
    if (!isEditing) {
      decoRanges.push(
        Decoration.widget({
          widget: new EditTitleWidget(item.titleEnd),
          side: -1,
        }).range(item.openFrom),
      );
    }

    const emptyWidget = isEmptyTitle ? { widget: new EmptyTitlePlaceholderWidget() } : {};
    if (!isOpen) {
      decoRanges.push(Decoration.replace(emptyWidget).range(item.titleEnd, item.closeTo));
      atomicRanges.push(ATOMIC_RANGE.range(item.titleEnd, item.closeTo));
      hiddenUntilLine = item.block.closeLine;
      continue;
    }

    if (item.titleEnd < item.openTo) {
      decoRanges.push(Decoration.replace(emptyWidget).range(item.titleEnd, item.openTo));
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

function mapMarkerPos(
  pos: number | undefined,
  tr: Transaction,
  resolved: ResolvedBlock[],
  validMarkers: Set<number>,
): number | undefined {
  if (pos === undefined) return undefined;
  const mapped = tr.changes.mapPos(pos, 1, MapMode.TrackDel);
  if (mapped === null) return undefined;
  if (validMarkers.has(mapped)) return mapped;
  const lineIdx = tr.newDoc.lineAt(mapped).number - 1;
  return resolved.find((item) => item.block.openLine === lineIdx)?.titleEnd;
}

interface DropdownState {
  blocks: DropdownBlock[];
  resolved: ResolvedBlock[];
  // Character offset of openLine.from + titleEndCol for each expanded dropdown.
  expanded: Set<number>;
  hovered: number | undefined;
  // Marker offset of the title line currently in direct text-editing mode, or undefined when clicking titles toggles.
  editingTitle: number | undefined;
  decorations: DecorationSet;
  atomic: RangeSet<RangeValue>;
  isLive: boolean;
}

const dropdownStateField = StateField.define<DropdownState>({
  create(state): DropdownState {
    const blocks = findDropdowns(readDocLines(state.doc));
    const resolved = resolveBlocks(state.doc, blocks);
    const expanded = new Set<number>();
    const isLive = isLivePreviewActive(state);
    const { decorations, atomic } = buildVisualState(state.doc, blocks, expanded, undefined, undefined, isLive);
    return { blocks, resolved, expanded, hovered: undefined, editingTitle: undefined, decorations, atomic, isLive };
  },

  update(value, tr): DropdownState {
    const isLive = isLivePreviewActive(tr.state);
    const blocks = tr.docChanged ? findDropdowns(readDocLines(tr.newDoc)) : value.blocks;
    const resolved = tr.docChanged ? resolveBlocks(tr.newDoc, blocks) : value.resolved;
    const validMarkers = new Set(resolved.map((item) => item.titleEnd));

    let stateChanged = tr.docChanged || isLive !== value.isLive;
    let expanded = value.expanded;
    let hovered = isLive ? value.hovered : undefined;
    let editingTitle = isLive ? value.editingTitle : undefined;

    if (tr.docChanged) {
      const mappedExpanded = new Set<number>();
      for (const oldPos of value.expanded) {
        const nextPos = mapMarkerPos(oldPos, tr, resolved, validMarkers);
        if (nextPos !== undefined) mappedExpanded.add(nextPos);
      }
      expanded = mappedExpanded;
      hovered = isLive ? mapMarkerPos(hovered, tr, resolved, validMarkers) : undefined;
      editingTitle = isLive ? mapMarkerPos(editingTitle, tr, resolved, validMarkers) : undefined;
    }

    let explicitEditingEffect = false;
    let hasExplicitFoldEffect = false;
    for (const effect of tr.effects) {
      if (effect.is(toggleDropdownEffect)) {
        hasExplicitFoldEffect = true;
        if (expanded === value.expanded) expanded = new Set(expanded);
        stateChanged = true;
        if (expanded.has(effect.value)) {
          expanded.delete(effect.value);
          hovered = undefined;
        } else if (validMarkers.has(effect.value)) {
          expanded.add(effect.value);
        }
      } else if (effect.is(setDropdownOpenEffect)) {
        hasExplicitFoldEffect = true;
        if (expanded === value.expanded) expanded = new Set(expanded);
        stateChanged = true;
        if (effect.value.open && validMarkers.has(effect.value.markerStart)) expanded.add(effect.value.markerStart);
        else expanded.delete(effect.value.markerStart);
      } else if (effect.is(setAllDropdownsEffect)) {
        hasExplicitFoldEffect = true;
        expanded = effect.value ? new Set(validMarkers) : new Set<number>();
        if (!effect.value) hovered = undefined;
        stateChanged = true;
      } else if (effect.is(setHoveredDropdownEffect)) {
        const nextHovered = isLive && effect.value !== undefined && validMarkers.has(effect.value) ? effect.value : undefined;
        if (nextHovered !== hovered) {
          hovered = nextHovered;
          stateChanged = true;
        }
      } else if (effect.is(setEditingTitleEffect)) {
        explicitEditingEffect = true;
        const nextEditing = isLive && effect.value !== undefined && validMarkers.has(effect.value) ? effect.value : undefined;
        if (nextEditing !== editingTitle) {
          editingTitle = nextEditing;
          stateChanged = true;
        }
      } else if (isLive && effect.is(scrollIntoViewEffectType)) {
        // Obsidian's in-file Cmd+F search scrolls to matches via scrollIntoView without changing tr.selection.
        const scrollRange = (effect.value as { range?: { from: number; to: number } } | null)?.range;
        if (scrollRange) {
          for (const item of resolved) {
            const landsInsideBody =
              (scrollRange.from > item.openTo && scrollRange.from < item.closeFrom) ||
              (scrollRange.to > item.openTo && scrollRange.to < item.closeFrom);
            if (landsInsideBody && !expanded.has(item.titleEnd)) {
              if (expanded === value.expanded) expanded = new Set(expanded);
              stateChanged = true;
              expanded.add(item.titleEnd);
            }
          }
        }
      }
    }

    if (isLive && tr.selection && !explicitEditingEffect) {
      const head = tr.selection.main.head;
      const headLineIdx = tr.newDoc.lineAt(head).number - 1;
      const onTitle = resolved.find((item) => item.block.openLine === headLineIdx);
      if (editingTitle !== undefined && (!onTitle || onTitle.titleEnd !== editingTitle)) {
        editingTitle = undefined;
        stateChanged = true;
      } else if (
        onTitle &&
        (tr.docChanged || tr.isUserEvent("select.keyboard") || tr.isUserEvent("select.pointer") || tr.isUserEvent("input"))
      ) {
        if (editingTitle !== onTitle.titleEnd) {
          editingTitle = onTitle.titleEnd;
          stateChanged = true;
        }
      }
    }

    // Auto-expand when selection enters a collapsed body (including when switching back from Source Mode).
    const enteredLivePreview = !value.isLive && isLive;
    if (isLive && !hasExplicitFoldEffect && (tr.selection || enteredLivePreview)) {
      const rangesToCheck = tr.selection ? tr.selection.ranges : tr.state.selection.ranges;
      for (const range of rangesToCheck) {
        for (const item of resolved) {
          if (item.openTo < range.head && range.head < item.closeFrom && !expanded.has(item.titleEnd)) {
            if (expanded === value.expanded) expanded = new Set(expanded);
            stateChanged = true;
            expanded.add(item.titleEnd);
          }
        }
      }
    }

    if (!stateChanged) return value;

    const { decorations, atomic } = buildVisualState(tr.newDoc, blocks, expanded, hovered, editingTitle, isLive);
    return { blocks, resolved, expanded, hovered, editingTitle, decorations, atomic, isLive };
  },

  provide(field) {
    return [
      EditorView.decorations.from(field, (value) => value.decorations),
      EditorView.atomicRanges.of((view) => view.state.field(field).atomic),
    ];
  },
});

// Draws the hover chunk overview box and unbroken vertical guide lines behind editor text in CM6 screen coordinates.
const dropdownVisualLayer = layer({
  above: false,
  class: "dropdown-visual-layer",
  update(update) {
    if (update.docChanged || update.viewportChanged || update.geometryChanged || update.selectionSet) return true;
    return update.transactions.some((tr) =>
      tr.effects.some(
        (effect) =>
          effect.is(toggleDropdownEffect) ||
          effect.is(setDropdownOpenEffect) ||
          effect.is(setAllDropdownsEffect) ||
          effect.is(setHoveredDropdownEffect) ||
          effect.is(setEditingTitleEffect),
      ),
    );
  },
  markers(view) {
    const fieldState = view.state.field(dropdownStateField, false);
    if (!fieldState || !fieldState.isLive || fieldState.blocks.length === 0) return [];
    const contentRect = view.contentDOM.getBoundingClientRect();
    if (contentRect.width === 0) return [];

    const scrollRect = view.scrollDOM.getBoundingClientRect();
    const scaleX = view.scaleX || 1;
    const scaleY = view.scaleY || 1;
    const isRtl = view.textDirection === Direction.RTL;
    const originLeft =
      (isRtl ? scrollRect.right - view.scrollDOM.clientWidth * scaleX : scrollRect.left) - view.scrollDOM.scrollLeft * scaleX;
    const originTop = scrollRect.top - view.scrollDOM.scrollTop * scaleY;
    const contentLeft = contentRect.left - originLeft;
    const contentRight = contentRect.right - originLeft;
    const docTop = view.documentTop - originTop;
    const maxScrollRight = view.scrollDOM.scrollWidth * scaleX - 2 * scaleX;
    const indentStep = 22 * scaleX;

    const resolved = fieldState.resolved;
    const { from: vpFrom, to: vpTo } = view.viewport;
    const markers: RectangleMarker[] = [];

    // Draw the hover highlight box first so vertical guide lines remain crisp above its subtle tint.
    if (fieldState.hovered !== undefined) {
      const hoveredItem = resolved.find((item) => item.titleEnd === fieldState.hovered);
      if (
        hoveredItem &&
        !hasCollapsedAncestor(hoveredItem, resolved, fieldState.expanded) &&
        hoveredItem.closeTo >= vpFrom &&
        hoveredItem.openFrom <= vpTo
      ) {
        const isOpen = fieldState.expanded.has(hoveredItem.titleEnd);
        const firstBlock = view.lineBlockAt(hoveredItem.openFrom);
        const lastPos =
          isOpen && hoveredItem.block.closeLine > hoveredItem.block.openLine + 1 ? hoveredItem.closeFrom - 1 : hoveredItem.openFrom;
        const lastBlock = view.lineBlockAt(lastPos);
        const depthOffset = Math.min(hoveredItem.block.depth, MAX_VISUAL_DEPTH) * indentStep;
        const left = isRtl
          ? Math.max(2 * scaleX, contentLeft - 4 * scaleX)
          : Math.max(2 * scaleX, contentLeft + depthOffset - 6 * scaleX);
        const right = isRtl
          ? Math.min(maxScrollRight, contentRight - depthOffset + 6 * scaleX)
          : Math.min(maxScrollRight, contentRight + 4 * scaleX);
        const width = Math.max(0, right - left);
        const topPad = isOpen ? 3 * scaleY : 2 * scaleY;
        const bottomPad = isOpen ? 5 * scaleY : 2 * scaleY;
        const top = docTop + firstBlock.top - topPad;
        const height = Math.max(0, lastBlock.bottom - firstBlock.top + topPad + bottomPad);
        markers.push(new RectangleMarker(isOpen ? "dropdown-hover-box is-expanded" : "dropdown-hover-box is-collapsed", left, top, width, height));
      }
    }

    let hiddenUntilLine: number | undefined;
    for (const item of resolved) {
      if (hiddenUntilLine !== undefined && item.block.openLine <= hiddenUntilLine) continue;
      if (!fieldState.expanded.has(item.titleEnd)) {
        hiddenUntilLine = item.block.closeLine;
        continue;
      }
      if (item.block.closeLine <= item.block.openLine + 1) continue;
      if (item.closeTo < vpFrom || item.openFrom > vpTo) continue;

      const firstBody = view.lineBlockAt(item.openTo + 1);
      const lastBody = view.lineBlockAt(item.closeFrom - 1);
      const depthOffset = Math.min(item.block.depth, MAX_VISUAL_DEPTH) * indentStep;
      const guideWidth = Math.max(1, scaleX);
      const guideLeft = isRtl
        ? contentRight - depthOffset - 10 * scaleX - guideWidth
        : contentLeft + depthOffset + 10 * scaleX;
      const guideTop = docTop + firstBody.top;
      const guideHeight = Math.max(0, lastBody.bottom - firstBody.top);
      markers.push(new RectangleMarker("dropdown-guide-line", guideLeft, guideTop, guideWidth, guideHeight));
    }

    return markers;
  },
});

// Indents direct block widgets (callouts, tables, math, HR, code-extension output panels) sitting inside expanded dropdown bodies.
const dropdownBodyWidgetIndenter = ViewPlugin.fromClass(
  class {
    private readonly measureReq: { read: () => Array<{ el: HTMLElement; depth: number | undefined }>; write: (items: Array<{ el: HTMLElement; depth: number | undefined }>) => void };

    constructor(private readonly view: EditorView) {
      this.measureReq = {
        read: () => this.collectWidgets(),
        write: (items) => {
          for (const { el, depth } of items) {
            if (depth === undefined) {
              if (el.classList.contains("dropdown-body-widget")) {
                el.classList.remove("dropdown-body-widget");
                el.style.removeProperty("--dropdown-depth");
              }
            } else {
              el.classList.add("dropdown-body-widget");
              el.style.setProperty("--dropdown-depth", String(depth));
            }
          }
        },
      };
      this.view.requestMeasure(this.measureReq);
    }

    private collectWidgets(): Array<{ el: HTMLElement; depth: number | undefined }> {
      const fieldState = this.view.state.field(dropdownStateField, false);
      const resolved = fieldState && fieldState.isLive ? fieldState.resolved : [];
      const results: Array<{ el: HTMLElement; depth: number | undefined }> = [];

      for (const child of Array.from(this.view.contentDOM.children)) {
        if (!(child instanceof HTMLElement)) continue;
        if (child.classList.contains("cm-line") && !child.classList.contains("hr")) continue;
        if (child.classList.contains("dropdown-end-spacer")) continue;

        let depth: number | undefined;
        if (fieldState?.isLive && resolved.length > 0) {
          try {
            const pos = this.view.posAtDOM(child);
            const lineIdx = this.view.state.doc.lineAt(pos).number - 1;
            const block = findDropdownAtLine(fieldState.blocks, lineIdx);
            if (block && lineIdx > block.openLine && lineIdx < block.closeLine) {
              const item = resolved.find((entry) => entry.block.openLine === block.openLine);
              if (item && fieldState.expanded.has(item.titleEnd) && !hasCollapsedAncestor(item, resolved, fieldState.expanded)) {
                depth = block.depth;
              }
            }
          } catch {
            // Detached or transitional widget nodes have no document position yet.
          }
        }
        results.push({ el: child, depth });
      }
      return results;
    }

    update(update: ViewUpdate): void {
      if (update.docChanged || update.viewportChanged || update.geometryChanged) {
        this.view.requestMeasure(this.measureReq);
      }
    }

    docViewUpdate(): void {
      this.view.requestMeasure(this.measureReq);
    }

    destroy(): void {
      for (const child of Array.from(this.view.contentDOM.children)) {
        if (!(child instanceof HTMLElement)) continue;
        if (child.classList.contains("dropdown-body-widget")) {
          child.classList.remove("dropdown-body-widget");
          child.style.removeProperty("--dropdown-depth");
        }
      }
    }
  },
);

// Per-view pointer hover, scroll-clear, blur-clear, and click-anywhere-on-title toggle plugin.
const dropdownInteractionPlugin = ViewPlugin.fromClass(
  class {
    private pendingToggleMarker: number | undefined;
    private readonly onMouseMove: (event: MouseEvent) => void;
    private readonly onMouseLeave: () => void;
    private readonly onScroll: () => void;
    private readonly onMouseDown: (event: MouseEvent) => void;
    private readonly onClick: (event: MouseEvent) => void;
    private readonly onBlur: () => void;

    constructor(private readonly view: EditorView) {
      // Listen on scrollDOM rather than EditorView.domEventHandlers so widgets with ignoreEvent() never create hover dead zones.
      this.onMouseMove = (event) => {
        const fieldState = this.view.state.field(dropdownStateField, false);
        if (!fieldState || !fieldState.isLive) return;
        const hit = this.findBlockAtEvent(event);
        const nextHovered = hit?.item.titleEnd;
        if (nextHovered !== fieldState.hovered) {
          this.view.dispatch({ effects: setHoveredDropdownEffect.of(nextHovered) });
        }
      };

      this.onMouseLeave = () => {
        const fieldState = this.view.state.field(dropdownStateField, false);
        if (fieldState?.hovered !== undefined) {
          this.view.dispatch({ effects: setHoveredDropdownEffect.of(undefined) });
        }
      };

      this.onScroll = () => {
        const fieldState = this.view.state.field(dropdownStateField, false);
        if (fieldState?.hovered !== undefined) {
          this.view.dispatch({ effects: setHoveredDropdownEffect.of(undefined) });
        }
      };

      this.onMouseDown = (event) => {
        this.pendingToggleMarker = undefined;
        if (event.button !== 0 || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
        const target = event.target instanceof Element ? event.target : null;
        if (!target || target.closest(INTERACTIVE_TITLE_SELECTOR)) return;
        if (!target.closest(".dropdown-title-line")) return;

        const fieldState = this.view.state.field(dropdownStateField, false);
        if (!fieldState || !fieldState.isLive) return;
        const hit = this.findBlockAtEvent(event);
        if (!hit || !hit.isOnTitle) return;
        if (fieldState.editingTitle === hit.item.titleEnd) return;

        if (event.detail === 1) {
          this.pendingToggleMarker = hit.item.titleEnd;
          event.preventDefault();
        }
      };

      this.onClick = (event) => {
        const marker = this.pendingToggleMarker;
        this.pendingToggleMarker = undefined;
        if (marker === undefined || event.button !== 0 || event.altKey) return;
        const target = event.target instanceof Element ? event.target : null;
        if (!target || target.closest(INTERACTIVE_TITLE_SELECTOR)) return;
        const hit = this.findBlockAtEvent(event);
        if (!hit || !hit.isOnTitle || hit.item.titleEnd !== marker) return;

        event.preventDefault();
        dispatchToggle(this.view, marker);
      };

      this.onBlur = () => {
        const fieldState = this.view.state.field(dropdownStateField, false);
        if (fieldState?.editingTitle !== undefined) {
          this.view.dispatch({ effects: setEditingTitleEffect.of(undefined) });
        }
      };

      const { scrollDOM, contentDOM } = this.view;
      scrollDOM.addEventListener("mousemove", this.onMouseMove, { passive: true });
      scrollDOM.addEventListener("mouseleave", this.onMouseLeave, { passive: true });
      scrollDOM.addEventListener("scroll", this.onScroll, { passive: true });
      contentDOM.addEventListener("mousedown", this.onMouseDown);
      contentDOM.addEventListener("click", this.onClick);
      contentDOM.addEventListener("blur", this.onBlur);
    }

    private findBlockAtEvent(event: MouseEvent): { item: ResolvedBlock; isOnTitle: boolean } | undefined {
      const fieldState = this.view.state.field(dropdownStateField, false);
      if (!fieldState || !fieldState.isLive || fieldState.blocks.length === 0) return undefined;
      const contentRect = this.view.contentDOM.getBoundingClientRect();
      if (event.clientX < contentRect.left - 8 || event.clientX > contentRect.right + 8) return undefined;

      const y = event.clientY - this.view.documentTop;
      if (y < 0) return undefined;
      const lineBlock = this.view.lineBlockAtHeight(y);
      if (y > lineBlock.bottom) return undefined;

      const lineIdx = this.view.state.doc.lineAt(lineBlock.from).number - 1;
      const block = findDropdownAtLine(fieldState.blocks, lineIdx);
      if (!block) return undefined;
      const resolved = fieldState.resolved;
      const item = resolved.find((entry) => entry.block.openLine === block.openLine);
      if (!item) return undefined;

      let visibleItem = item;
      for (const candidate of resolved) {
        if (
          candidate.block.openLine < visibleItem.block.openLine &&
          visibleItem.block.openLine <= candidate.block.closeLine &&
          !fieldState.expanded.has(candidate.titleEnd)
        ) {
          visibleItem = candidate;
        }
      }
      return { item: visibleItem, isOnTitle: lineIdx === visibleItem.block.openLine };
    }

    destroy(): void {
      const { scrollDOM, contentDOM } = this.view;
      scrollDOM.removeEventListener("mousemove", this.onMouseMove);
      scrollDOM.removeEventListener("mouseleave", this.onMouseLeave);
      scrollDOM.removeEventListener("scroll", this.onScroll);
      contentDOM.removeEventListener("mousedown", this.onMouseDown);
      contentDOM.removeEventListener("click", this.onClick);
      contentDOM.removeEventListener("blur", this.onBlur);
    }
  },
);

function clampPosOutOfHiddenMarkers(
  pos: number,
  oldPos: number,
  doc: Text,
  resolved: ResolvedBlock[],
  expanded: Set<number>,
): number {
  for (const item of resolved) {
    const isOpen = expanded.has(item.titleEnd);
    if (!isOpen && pos > item.titleEnd && pos <= item.closeTo) {
      // Stop collapsed title selections at titleEnd so typing or deleting never touches hidden body text or closer.
      return item.titleEnd;
    }
    if (isOpen && pos > item.titleEnd && pos <= item.openTo) {
      return item.titleEnd;
    }
    if (isOpen && pos >= item.closeFrom && pos <= item.closeTo) {
      const direction: 1 | -1 = pos >= oldPos ? 1 : -1;
      const primary = findNearestVisiblePos(doc, resolved, expanded, item.block.closeLine + direction, direction, direction === 1 ? 0 : "end");
      const fallback = findNearestVisiblePos(doc, resolved, expanded, item.block.closeLine - direction, (direction * -1) as 1 | -1, direction === 1 ? "end" : 0);
      return primary ?? fallback ?? item.titleEnd;
    }
  }
  return pos;
}

// Clamps selections out of hidden opener/closer markers (including collapsed closeTo) and blocks interactive partial marker edits.
const protectHiddenMarkers = EditorState.transactionFilter.of((tr: Transaction) => {
  if (!isLivePreviewActive(tr.startState)) return tr;
  const fieldState = tr.startState.field(dropdownStateField, false);
  if (!fieldState || fieldState.blocks.length === 0) return tr;

  const doc = tr.startState.doc;
  const resolved = fieldState.resolved;

  if (tr.docChanged) {
    if (tr.annotation(internalDropdownEdit) || tr.isUserEvent("undo") || tr.isUserEvent("redo")) return tr;
    // Never reject remote sync, programmatic writes, or other plugins' document updates.
    const isInteractiveEdit = tr.isUserEvent("input") || tr.isUserEvent("delete");
    if (!isInteractiveEdit) return tr;
    const isDelete = tr.isUserEvent("delete");
    let corruptsMarker = false;
    tr.changes.iterChangedRanges((fromA, toA) => {
      if (corruptsMarker) return;
      for (const item of resolved) {
        // Allowing full-block deletion (such as Cmd+A + Delete or deleting a whole selected dropdown) is safe.
        if (fromA <= item.openFrom && toA >= item.closeTo) continue;
        const hitsOpenMarker = toA > item.titleEnd && fromA < item.openTo;
        const hitsCloseMarker = toA > item.closeFrom && fromA < item.closeTo;
        const hitsCollapsedBody = !fieldState.expanded.has(item.titleEnd) && toA > item.titleEnd && fromA < item.closeTo;
        const hitsOpenBoundaryNewline = isDelete && fieldState.expanded.has(item.titleEnd) && toA > item.openTo && fromA < Math.min(doc.length, item.openTo + 1);
        const hitsCloseBoundaryNewline = isDelete && fieldState.expanded.has(item.titleEnd) && item.closeFrom > 0 && toA > item.closeFrom - 1 && fromA < item.closeFrom;
        if (hitsOpenMarker || hitsCloseMarker || hitsCollapsedBody || hitsOpenBoundaryNewline || hitsCloseBoundaryNewline) {
          corruptsMarker = true;
          return;
        }
      }
    });
    return corruptsMarker ? [] : tr;
  }

  if (!tr.selection) return tr;
  const oldRanges = tr.startState.selection.ranges;
  let adjusted = false;
  const nextRanges: SelectionRange[] = tr.selection.ranges.map((range, idx) => {
    const prev = oldRanges[idx] ?? tr.startState.selection.main;
    const anchor = clampPosOutOfHiddenMarkers(range.anchor, prev.anchor, doc, resolved, fieldState.expanded);
    const head = clampPosOutOfHiddenMarkers(range.head, prev.head, doc, resolved, fieldState.expanded);
    if (anchor !== range.anchor || head !== range.head) {
      adjusted = true;
      return EditorSelection.range(anchor, head);
    }
    return range;
  });
  return adjusted ? [tr, { selection: EditorSelection.create(nextRanges, tr.selection.mainIndex) }] : tr;
});

function getResolvedBlocks(state: EditorState): { resolved: ResolvedBlock[]; expanded: Set<number> } | undefined {
  if (!isLivePreviewActive(state)) return undefined;
  const fieldState = state.field(dropdownStateField, false);
  if (!fieldState || fieldState.blocks.length === 0) return undefined;
  return { resolved: fieldState.resolved, expanded: fieldState.expanded };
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
  ensureSyntaxTree(state, Math.min(state.doc.length, Math.max(view.viewport.to, item.closeTo + 500)), 50);
  view.dispatch({
    changes: { from: splitAt, to: item.openTo, insert },
    selection: EditorSelection.cursor(nextCursor),
    effects: [setDropdownOpenEffect.of({ markerStart: splitAt, open: true }), setEditingTitleEffect.of(undefined)],
    annotations: internalDropdownEdit.of(true),
    scrollIntoView: true,
    userEvent: "input",
  });
  return true;
}

function handleBackspaceKey(view: EditorView): boolean {
  const { state } = view;
  if (state.readOnly) return false;
  const ctx = getResolvedBlocks(state);
  if (!ctx) return false;

  const doc = state.doc;
  // Guard multi-cursor backspaces from eating any protected marker boundary.
  if (state.selection.ranges.length > 1) {
    return state.selection.ranges.some((range) => {
      if (!range.empty) return false;
      const line = doc.lineAt(range.head);
      const lineIdx = line.number - 1;
      return (
        range.head === line.from &&
        ctx.resolved.some(
          (entry) =>
            (entry.block.openLine + 1 === lineIdx && ctx.expanded.has(entry.titleEnd)) ||
            entry.block.closeLine + 1 === lineIdx,
        )
      );
    });
  }

  const range = state.selection.main;
  if (!range.empty) return false;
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
        annotations: internalDropdownEdit.of(true),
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
        annotations: internalDropdownEdit.of(true),
        userEvent: "delete.backward",
      });
    }
    return true;
  }

  // Prevent Backspace on the line directly below a dropdown from corrupting the hidden closer line.
  const aboveItem = ctx.resolved.find((entry) => entry.block.closeLine + 1 === lineIdx);
  if (aboveItem && range.head === line.from) {
    if (line.text === "" && line.to < doc.length && !isLineHidden(lineIdx + 1, ctx.resolved, ctx.expanded)) {
      view.dispatch({
        changes: { from: line.from, to: line.to + 1, insert: "" },
        selection: EditorSelection.cursor(line.from),
        annotations: internalDropdownEdit.of(true),
        userEvent: "delete.backward",
      });
    } else if (line.text === "" && line.from > 0) {
      const target = findNearestVisiblePos(doc, ctx.resolved, ctx.expanded, aboveItem.block.closeLine - 1, -1, "end") ?? 0;
      view.dispatch({
        changes: { from: line.from - 1, to: line.to, insert: "" },
        selection: EditorSelection.cursor(target),
        annotations: internalDropdownEdit.of(true),
        userEvent: "delete.backward",
      });
    }
    return true;
  }
  return false;
}

function handleDeleteKey(view: EditorView): boolean {
  const { state } = view;
  if (state.readOnly) return false;
  const ctx = getResolvedBlocks(state);
  if (!ctx) return false;

  for (const range of state.selection.ranges) {
    if (!range.empty) continue;
    for (const item of ctx.resolved) {
      if (range.head === item.titleEnd) return true;
      if (ctx.expanded.has(item.titleEnd) && item.block.closeLine > item.block.openLine + 1 && range.head === item.closeFrom - 1) return true;
    }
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
  view.dispatch({ selection: EditorSelection.cursor(target), scrollIntoView: true, userEvent: "select.keyboard" });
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
  view.dispatch({ selection: EditorSelection.cursor(target), scrollIntoView: true, userEvent: "select.keyboard" });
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

  // Let CodeMirror step across soft-wrapped visual lines within the same document line before jumping past hidden lines.
  const moved = view.moveVertically(range, true);
  if (doc.lineAt(moved.head).number === line.number && moved.head !== range.head) return false;

  const col = range.head - line.from;
  const target = findNearestVisiblePos(doc, ctx.resolved, ctx.expanded, lineIdx + 1, 1, col);
  if (target === undefined) return true;
  view.dispatch({ selection: EditorSelection.cursor(target), scrollIntoView: true, userEvent: "select.keyboard" });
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

  const moved = view.moveVertically(range, false);
  if (doc.lineAt(moved.head).number === line.number && moved.head !== range.head) return false;

  const col = range.head - line.from;
  const target = findNearestVisiblePos(doc, ctx.resolved, ctx.expanded, lineIdx - 1, -1, col);
  if (target === undefined) return true;
  view.dispatch({ selection: EditorSelection.cursor(target), scrollIntoView: true, userEvent: "select.keyboard" });
  return true;
}

function handleLineEnd(view: EditorView, extendSelection: boolean): boolean {
  const { state } = view;
  const range = state.selection.main;
  if (state.selection.ranges.length > 1) return false;
  const ctx = getResolvedBlocks(state);
  if (!ctx) return false;

  const line = state.doc.lineAt(range.head);
  const item = ctx.resolved.find((entry) => entry.block.openLine === line.number - 1);
  if (!item) return false;
  const nextRange = extendSelection ? EditorSelection.range(range.anchor, item.titleEnd) : EditorSelection.cursor(item.titleEnd);
  view.dispatch({ selection: nextRange, scrollIntoView: true, userEvent: "select.keyboard" });
  return true;
}

function createDropdownExtension(): Extension {
  return [
    dropdownStateField,
    dropdownVisualLayer,
    dropdownBodyWidgetIndenter,
    dropdownInteractionPlugin,
    protectHiddenMarkers,
    Prec.high(
      keymap.of([
        { key: "Enter", run: handleEnterKey },
        { key: "Backspace", run: handleBackspaceKey },
        { key: "Delete", run: handleDeleteKey },
        { key: "ArrowRight", run: handleArrowRight },
        { key: "ArrowLeft", run: handleArrowLeft },
        { key: "ArrowDown", run: handleArrowDown },
        { key: "ArrowUp", run: handleArrowUp },
        { key: "End", run: (view) => handleLineEnd(view, false), shift: (view) => handleLineEnd(view, true) },
        { mac: "Cmd-ArrowRight", run: (view) => handleLineEnd(view, false) },
        { mac: "Shift-Cmd-ArrowRight", run: (view) => handleLineEnd(view, true) },
        { mac: "Ctrl-e", run: (view) => handleLineEnd(view, false) },
        { mac: "Shift-Ctrl-e", run: (view) => handleLineEnd(view, true) },
      ]),
    ),
  ];
}

type EditorWithCm = Editor & { cm?: EditorView };

function getSelectedLineRange(editor: Editor): { fromLine: number; toLine: number } {
  const from = editor.getCursor("from");
  const to = editor.getCursor("to");
  return { fromLine: from.line, toLine: to.line > from.line && to.ch === 0 ? to.line - 1 : to.line };
}

function applyLineEdit(editor: Editor, edit: LineRangeEdit | undefined): void {
  if (!edit) return;
  const cm = (editor as EditorWithCm).cm;
  if (!cm) {
    const toLineText = editor.getLine(edit.toLine);
    editor.replaceRange(edit.newLines.join("\n"), { line: edit.fromLine, ch: 0 }, { line: edit.toLine, ch: toLineText.length });
    editor.setCursor({ line: edit.cursorLine, ch: edit.cursorCh });
    editor.focus();
    return;
  }

  const doc = cm.state.doc;
  if (edit.unwrapBlock) {
    // Delete only the opener suffix and closer line in one atomic transaction so nested expanded dropdowns stay open.
    const openLine = doc.line(edit.unwrapBlock.openLine + 1);
    const closeLine = doc.line(edit.unwrapBlock.closeLine + 1);
    const changes: ChangeSpec[] = [];
    if (openLine.from + edit.unwrapBlock.titleEndCol < openLine.to) {
      changes.push({ from: openLine.from + edit.unwrapBlock.titleEndCol, to: openLine.to, insert: "" });
    }
    if (closeLine.from > 0) {
      changes.push({ from: closeLine.from - 1, to: closeLine.to, insert: "" });
    } else {
      changes.push({ from: closeLine.from, to: Math.min(doc.length, closeLine.to + 1), insert: "" });
    }
    const targetPos = openLine.from + edit.unwrapBlock.titleEndCol;
    cm.dispatch({
      changes,
      selection: EditorSelection.cursor(targetPos),
      effects: setEditingTitleEffect.of(undefined),
      annotations: internalDropdownEdit.of(true),
      scrollIntoView: true,
    });
    cm.focus();
    return;
  }

  const fromPos = doc.line(edit.fromLine + 1).from;
  const toPos = doc.line(edit.toLine + 1).to;
  const insertedText = edit.newLines.join("\n");
  const cursorLineOffset = edit.cursorLine - edit.fromLine;
  let cursorPos = fromPos;
  for (let i = 0; i < cursorLineOffset; i++) {
    cursorPos += (edit.newLines[i]?.length ?? 0) + 1;
  }
  cursorPos += edit.cursorCh;

  const effects: StateEffect<unknown>[] = [];
  if (edit.openMarkerLine !== undefined) {
    const markerLineOffset = edit.openMarkerLine - edit.fromLine;
    let markerLineStart = fromPos;
    for (let i = 0; i < markerLineOffset; i++) {
      markerLineStart += (edit.newLines[i]?.length ?? 0) + 1;
    }
    const markerLineText = edit.newLines[markerLineOffset] ?? "";
    const markerStart = markerLineStart + Math.max(0, markerLineText.length - OPEN_MARKER.length);
    effects.push(setDropdownOpenEffect.of({ markerStart, open: true }));
    if (edit.cursorLine === edit.openMarkerLine) effects.push(setEditingTitleEffect.of(markerStart));
  }

  // Single atomic transaction keeps Undo/Redo cursor restoration clean and avoids collapsed intermediate states.
  cm.dispatch({
    changes: { from: fromPos, to: toPos, insert: insertedText },
    selection: EditorSelection.cursor(cursorPos),
    effects,
    annotations: internalDropdownEdit.of(true),
    scrollIntoView: true,
  });
  ensureSyntaxTree(cm.state, Math.min(cm.state.doc.length, Math.max(cm.viewport.to, fromPos + insertedText.length + 500)), 50);
  cm.focus();
}

function toggleDropdownAtCursor(editor: Editor): boolean {
  const cm = (editor as EditorWithCm).cm;
  if (!cm || !isLivePreviewActive(cm.state)) return false;
  const blocks = findDropdowns(readDocLines(cm.state.doc));
  const block = findDropdownAtLine(blocks, editor.getCursor().line);
  if (!block) return false;
  const openLine = cm.state.doc.line(block.openLine + 1);
  dispatchToggle(cm, openLine.from + block.titleEndCol);
  return true;
}

function setAllDropdowns(editor: Editor, open: boolean): void {
  const cm = (editor as EditorWithCm).cm;
  if (!cm || !isLivePreviewActive(cm.state)) return;
  if (open) {
    ensureSyntaxTree(cm.state, cm.state.doc.length, 50);
    cm.dispatch({ effects: setAllDropdownsEffect.of(true), selection: cm.state.selection });
    return;
  }
  const fieldState = cm.state.field(dropdownStateField, false);
  const topBlocks = fieldState ? fieldState.resolved.filter((item) => item.block.depth === 0) : [];
  const clamped = clampSelectionOutOfCollapsed(cm.state.selection, topBlocks);
  const effects: StateEffect<unknown>[] = [setAllDropdownsEffect.of(false), setEditingTitleEffect.of(undefined)];
  cm.dispatch({ effects, selection: clamped.selection });
}

export default class DropdownBlocksPlugin extends Plugin {
  onload(): void {
    this.registerEditorExtension(createDropdownExtension());

    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu: Menu, editor: Editor, _info: MarkdownView | MarkdownFileInfo) => {
        const cm = (editor as EditorWithCm).cm;
        const isLive = cm ? isLivePreviewActive(cm.state) : true;
        const lines = editor.getValue().split("\n");
        const blocks = findDropdowns(lines);
        const cursorLine = editor.getCursor().line;
        const currentBlock = findDropdownAtLine(blocks, cursorLine);
        const inCodeFence = isLineInsideCodeFence(lines, cursorLine);

        if (editor.somethingSelected()) {
          if (!inCodeFence) {
            menu.addItem((item) =>
              item
                .setTitle("Wrap in dropdown")
                .setIcon("chevrons-down-up")
                .setSection("selection")
                .onClick(() => {
                  const freshLines = editor.getValue().split("\n");
                  const { fromLine, toLine } = getSelectedLineRange(editor);
                  applyLineEdit(editor, buildWrapSelectionEdit(freshLines, fromLine, toLine));
                }),
            );
          }
        } else if (!inCodeFence) {
          const currentLineText = lines[cursorLine] ?? "";
          if (currentLineText.trim() !== "" && !isMarkerLine(currentLineText)) {
            menu.addItem((item) =>
              item
                .setTitle("Turn line into dropdown")
                .setIcon("chevron-right")
                .onClick(() => {
                  const freshLines = editor.getValue().split("\n");
                  applyLineEdit(editor, buildTurnLineEdit(freshLines, editor.getCursor().line));
                }),
            );
            menu.addItem((item) =>
              item
                .setTitle("Insert empty dropdown")
                .setIcon("list-collapse")
                .onClick(() => {
                  const freshLines = editor.getValue().split("\n");
                  applyLineEdit(editor, buildInsertEmptyEdit(freshLines, editor.getCursor().line));
                }),
            );
          } else {
            menu.addItem((item) =>
              item
                .setTitle("Insert dropdown")
                .setIcon("chevron-right")
                .onClick(() => {
                  const freshLines = editor.getValue().split("\n");
                  applyLineEdit(editor, buildInsertEmptyEdit(freshLines, editor.getCursor().line));
                }),
            );
          }
        }

        if (currentBlock) {
          if (isLive) {
            menu.addItem((item) =>
              item
                .setTitle("Edit dropdown title")
                .setIcon("pencil")
                .onClick(() => {
                  const activeCm = (editor as EditorWithCm).cm;
                  if (!activeCm) return;
                  const freshBlocks = findDropdowns(activeCm.state.doc.toString().split("\n"));
                  const freshBlock = findDropdownAtLine(freshBlocks, editor.getCursor().line);
                  if (!freshBlock) return;
                  const openLine = activeCm.state.doc.line(freshBlock.openLine + 1);
                  const markerStart = openLine.from + freshBlock.titleEndCol;
                  enterTitleEdit(activeCm, markerStart, markerStart);
                }),
            );
            menu.addItem((item) =>
              item
                .setTitle("Toggle dropdown")
                .setIcon("chevrons-up-down")
                .onClick(() => {
                  toggleDropdownAtCursor(editor);
                }),
            );
          }
          menu.addItem((item) =>
            item
              .setTitle("Unwrap dropdown")
              .setIcon("ungroup")
              .onClick(() => {
                const freshLines = editor.getValue().split("\n");
                const freshBlock = findDropdownAtLine(findDropdowns(freshLines), editor.getCursor().line);
                if (freshBlock) applyLineEdit(editor, buildUnwrapEdit(freshLines, freshBlock));
              }),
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
          const { fromLine, toLine } = getSelectedLineRange(editor);
          applyLineEdit(editor, buildWrapSelectionEdit(lines, fromLine, toLine));
          return;
        }
        const cursorLine = editor.getCursor().line;
        if (isLineInsideCodeFence(lines, cursorLine)) return;
        const currentText = lines[cursorLine] ?? "";
        if (currentText.trim() !== "" && !isMarkerLine(currentText)) {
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
        const lines = editor.getValue().split("\n");
        const { fromLine, toLine } = getSelectedLineRange(editor);
        const edit = buildWrapSelectionEdit(lines, fromLine, toLine);
        if (!edit) return false;
        if (!checking) applyLineEdit(editor, edit);
        return true;
      },
    });

    this.addCommand({
      id: "edit-dropdown-title",
      name: "Edit dropdown title",
      editorCheckCallback: (checking, editor) => {
        const cm = (editor as EditorWithCm).cm;
        if (!cm || !isLivePreviewActive(cm.state)) return false;
        const blocks = findDropdowns(readDocLines(cm.state.doc));
        const block = findDropdownAtLine(blocks, editor.getCursor().line);
        if (!block) return false;
        if (!checking) {
          const openLine = cm.state.doc.line(block.openLine + 1);
          const markerStart = openLine.from + block.titleEndCol;
          enterTitleEdit(cm, markerStart, markerStart);
        }
        return true;
      },
    });

    this.addCommand({
      id: "toggle-dropdown",
      name: "Toggle dropdown",
      editorCheckCallback: (checking, editor) => {
        const cm = (editor as EditorWithCm).cm;
        if (!cm || !isLivePreviewActive(cm.state)) return false;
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
      editorCheckCallback: (checking, editor) => {
        const cm = (editor as EditorWithCm).cm;
        if (!cm || !isLivePreviewActive(cm.state)) return false;
        if (!checking) setAllDropdowns(editor, false);
        return true;
      },
    });

    this.addCommand({
      id: "expand-all-dropdowns",
      name: "Expand all dropdowns",
      editorCheckCallback: (checking, editor) => {
        const cm = (editor as EditorWithCm).cm;
        if (!cm || !isLivePreviewActive(cm.state)) return false;
        if (!checking) setAllDropdowns(editor, true);
        return true;
      },
    });
  }
}
