import { finishRenderMath, ItemView, loadMathJax, MarkdownView, Notice, Plugin, renderMath, SearchComponent, setIcon, stripHeadingForLink, type HeadingCache, type HoverParent, type HoverPopover, type TFile } from "obsidian";
import { parseHeadingTokens } from "./heading-text";
import { moveSection, type DropPlace } from "./move-section";

const VIEW_TYPE = "structured-outline";

interface OutlineItem {
  heading: HeadingCache;
  key: string;
  parent: OutlineItem | null;
  el: HTMLElement;
  selfEl: HTMLElement;
  childrenEl: HTMLElement | null;
}

// A heading on its way to a new place. Obsidian's editor also accepts it, and inserts a link to the heading.
interface DraggedHeading {
  source: string;
  type: "heading";
  icon: string;
  title: string;
  heading: HeadingCache;
  file: TFile;
  item: OutlineItem;
}

declare module "obsidian" {
  interface App {
    // Obsidian's own drag and drop, which is not in its public types.
    dragManager?: {
      handleDrag?(el: HTMLElement, start: (evt: DragEvent) => DraggedHeading | null): void;
      handleDrop?(el: HTMLElement, over: (evt: DragEvent, dragged: DraggedHeading, isOver: boolean) => { dropEffect: "move"; hoverEl: HTMLElement; hoverClass: string } | null): void;
    };
  }
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

class OutlineView extends ItemView implements HoverParent {
  hoverPopover: HoverPopover | null = null;
  private note: MarkdownView | null = null;
  private items: OutlineItem[] = [];
  private signature = "";
  private activeItem: OutlineItem | null = null;
  private collapsedKeys = new Map<string, Set<string>>();
  private query = "";
  private jumpedAt = 0;
  private scrollRafId: number | undefined;
  private trackedDocuments = new WeakSet<Document>();
  private headerEl!: HTMLElement;
  private buttonsEl!: HTMLElement;
  private levelEl!: HTMLInputElement;
  private treeEl!: HTMLElement;
  private emptyEl!: HTMLElement;

  getViewType(): string {
    return VIEW_TYPE;
  }

  getDisplayText(): string {
    return "Structured outline";
  }

  getIcon(): string {
    return "list-tree";
  }

  private setActive(item: OutlineItem | null): void {
    // A heading inside a collapsed section is not on screen, so the collapsed section takes the highlight.
    let shown = item;
    if (this.query === "") {
      for (let ancestor = item?.parent ?? null; ancestor; ancestor = ancestor.parent) {
        if (ancestor.el.hasClass("is-collapsed")) shown = ancestor;
      }
    }
    if (shown === this.activeItem) return;
    this.activeItem?.selfEl.removeClass("is-active");
    this.activeItem = shown;
    shown?.selfEl.addClass("is-active");
    shown?.selfEl.scrollIntoView({ block: "nearest" });
  }

  private syncActive(): void {
    // A jump scrolls the note and switches tabs, and the clicked heading keeps the highlight while it does.
    if (Date.now() - this.jumpedAt < 500) return;
    // getScroll is typed as a number, but reading view returns null until it has measured its sections.
    const top: number | null = this.note?.currentMode.getScroll() ?? null;
    let current: OutlineItem | null = null;
    if (top !== null) {
      for (const item of this.items) {
        // The extra line makes a heading that sits exactly at the top edge count as reached.
        if (item.heading.position.start.line > top + 1) break;
        current = item;
      }
    }
    this.setActive(current);
  }

  private scheduleSyncActive(): void {
    if (this.scrollRafId !== undefined) return;
    this.scrollRafId = window.requestAnimationFrame(() => {
      this.scrollRafId = undefined;
      this.syncActive();
    });
  }

  private watchDocumentScroll(doc: Document): void {
    if (this.trackedDocuments.has(doc)) return;
    this.trackedDocuments.add(doc);
    const nodeCtor = doc.defaultView?.Node ?? Node;
    // Scroll events do not bubble, so one capturing listener per window hears the note's scroller in both editing and reading view.
    this.registerDomEvent(doc, "scroll", (evt) => {
      if (evt.target instanceof nodeCtor && this.note?.contentEl.contains(evt.target)) this.scheduleSyncActive();
    }, { capture: true });
  }

  private setCollapsed(item: OutlineItem, isCollapsed: boolean): void {
    item.el.toggleClass("is-collapsed", isCollapsed);
    const path = this.note?.file?.path;
    if (path === undefined) return;
    const keys = this.collapsedKeys.get(path) ?? new Set<string>();
    this.collapsedKeys.set(path, keys);
    if (isCollapsed) keys.add(item.key);
    else keys.delete(item.key);
  }

  // Opens the tree down to one heading level and collapses everything deeper.
  private showLevel(level: number): void {
    const open = new Set(this.items.filter((item) => item.heading.level <= level).map((item) => item.parent));
    for (const item of this.items) {
      if (item.childrenEl) this.setCollapsed(item, !open.has(item));
    }
  }

  // Puts the slider at the deepest level that is on screen, since a click on an arrow can change it too.
  private syncLevel(): void {
    if (this.items.length === 0) {
      this.levelEl.toggle(false);
      return;
    }
    const levels = this.items.map((item) => item.heading.level);
    this.levelEl.toggle(new Set(levels).size > 1);
    const hidden = new Set<OutlineItem>();
    for (const item of this.items) {
      if (item.parent && (hidden.has(item.parent) || item.parent.el.hasClass("is-collapsed"))) hidden.add(item);
    }
    const visibleLevels = this.items.filter((item) => !hidden.has(item)).map((item) => item.heading.level);
    this.levelEl.min = String(Math.min(...levels));
    this.levelEl.max = String(Math.max(...levels));
    this.levelEl.value = String(visibleLevels.length > 0 ? Math.max(...visibleLevels) : Math.min(...levels));
  }

  private findDrop(evt: DragEvent, dragged: OutlineItem): { target: OutlineItem; place: DropPlace } | null {
    const target = this.items.find((item) => evt.target instanceof Node && item.selfEl.contains(evt.target));
    for (let above: OutlineItem | null | undefined = target; above; above = above.parent) {
      if (above === dragged) return null;
    }
    // The outline can be rebuilt during a drag, and then the dragged heading is no longer in it.
    if (!target || !this.items.includes(dragged)) return null;
    const { top, height } = target.selfEl.getBoundingClientRect();
    const depth = (evt.clientY - top) / height;
    return { target, place: depth < 0.25 ? "before" : depth > 0.75 ? "after" : "inside" };
  }

  private async dropSection(dragged: OutlineItem, target: OutlineItem, place: DropPlace): Promise<void> {
    const { note, items } = this;
    if (!note?.file) return;
    const fromIndex = items.indexOf(dragged);
    const toIndex = items.indexOf(target);
    if (fromIndex === -1 || toIndex === -1) return;

    const moveWithRanges = (text: string, ranges: { start: number; end: number }[]): string => {
      // Obsidian lists the headings a moment after each edit, and until then their offsets point at the wrong text.
      if (!items.every(({ heading: { heading } }, idx) => {
        const range = ranges[idx];
        return range !== undefined && text.slice(range.start, range.end).includes(heading);
      })) {
        new Notice("The outline is still catching up with your edit. Try again in a moment.");
        return text;
      }
      const spots = items.map(({ heading }, idx) => ({ level: heading.level, start: ranges[idx]!.start }));
      const moved = moveSection(text, spots, fromIndex, toIndex, place);
      if (moved === null) new Notice("Could not move this section here (it would exceed heading level 6 or re-level an underlined heading).");
      return moved ?? text;
    };

    if (note.getMode() === "preview") {
      await this.app.vault.process(note.file, (text) =>
        moveWithRanges(text, items.map(({ heading: { position } }) => ({ start: position.start.offset, end: position.end.offset }))),
      );
      return;
    }

    // In edit mode CodeMirror normalizes CRLF to LF, so convert line/col positions through editor.posToOffset.
    const text = note.editor.getValue();
    const ranges = items.map(({ heading: { position } }) => ({
      start: note.editor.posToOffset({ line: position.start.line, ch: position.start.col }),
      end: note.editor.posToOffset({ line: position.end.line, ch: position.end.col }),
    }));
    const moved = moveWithRanges(text, ranges);
    if (moved === text) return;

    let start = 0;
    while (start < text.length && start < moved.length && text[start] === moved[start]) start += 1;
    let tail = 0;
    while (tail < Math.min(text.length, moved.length) - start && text.at(-1 - tail) === moved.at(-1 - tail)) tail += 1;
    // Avoid splitting a UTF-16 surrogate pair at either edit boundary.
    if (start > 0 && isHighSurrogate(text.charCodeAt(start - 1))) start -= 1;
    if (tail > 0 && (isLowSurrogate(text.charCodeAt(text.length - tail)) || isLowSurrogate(moved.charCodeAt(moved.length - tail)))) tail -= 1;

    note.editor.replaceRange(moved.slice(start, moved.length - tail), note.editor.offsetToPos(start), note.editor.offsetToPos(text.length - tail));
    // The outline follows the saved note, and Obsidian would otherwise wait two seconds to save it.
    await note.save();
  }

  private applyFilter(): void {
    this.treeEl.toggleClass("is-filtering", this.query !== "");
    // A parent comes before its children in this.items, so a matching child can re-show a parent this loop already hid.
    for (const item of this.items) {
      const isMatch = this.query !== "" && item.heading.heading.toLowerCase().includes(this.query);
      item.selfEl.toggleClass("is-match", isMatch);
      item.el.toggle(this.query === "");
      if (isMatch) {
        for (let shown: OutlineItem | null = item; shown; shown = shown.parent) shown.el.show();
      }
    }
  }

  private addCollapseIcon(item: OutlineItem): HTMLElement {
    item.selfEl.addClass("mod-collapsible");
    const iconEl = createDiv("tree-item-icon collapse-icon");
    item.selfEl.prepend(iconEl);
    setIcon(iconEl, "right-triangle");
    iconEl.addEventListener("click", (evt) => {
      // Without this the click would also reach the row and jump to the heading.
      evt.stopPropagation();
      this.setCollapsed(item, !item.el.hasClass("is-collapsed"));
      this.syncLevel();
      this.syncActive();
    });
    return item.el.createDiv("tree-item-children");
  }

  private buildTree(file: TFile | null, headings: HeadingCache[]): void {
    this.treeEl.empty();
    this.items = [];
    this.activeItem = null;
    this.emptyEl.toggle(headings.length === 0);
    const collapsed = file ? this.collapsedKeys.get(file.path) : undefined;
    const ancestors: OutlineItem[] = [];
    const repeats = new Map<string, number>();
    for (const heading of headings) {
      while ((ancestors.at(-1)?.heading.level ?? 0) >= heading.level) ancestors.pop();
      const parent = ancestors.at(-1) ?? null;
      if (parent && !parent.childrenEl) parent.childrenEl = this.addCollapseIcon(parent);

      // Two headings can share a level and a title, so the key also counts the repeats.
      const title = `${heading.level} ${heading.heading}`;
      const repeat = repeats.get(title) ?? 0;
      repeats.set(title, repeat + 1);
      const key = `${title} ${repeat}`;

      const el = (parent?.childrenEl ?? this.treeEl).createDiv("tree-item");
      el.toggleClass("is-collapsed", collapsed?.has(key) ?? false);
      const selfEl = el.createDiv("tree-item-self is-clickable");
      renderHeadingText(selfEl.createDiv("tree-item-inner"), heading.heading);
      const item: OutlineItem = { heading, key, parent, el, selfEl, childrenEl: null };
      selfEl.addEventListener("click", () => {
        const note = this.note;
        if (!note) return;
        this.jumpedAt = Date.now();
        this.setActive(item);
        this.app.workspace.setActiveLeaf(note.leaf, { focus: true });
        note.setEphemeralState({ line: item.heading.position.start.line });
      });
      selfEl.addEventListener("mouseover", (event) => {
        if (!file) return;
        const linktext = `#${stripHeadingForLink(item.heading.heading)}`;
        this.app.workspace.trigger("hover-link", { event, source: VIEW_TYPE, hoverParent: this, targetEl: selfEl, linktext, sourcePath: file.path });
      });
      this.app.dragManager?.handleDrag?.(selfEl, () => file && {
        source: VIEW_TYPE,
        type: "heading",
        icon: "heading-glyph",
        title: item.heading.heading,
        heading: item.heading,
        file,
        item,
      });
      this.items.push(item);
      ancestors.push(item);
    }
    // MathJax collects the styles its output needs and adds them to the page in this one call.
    void finishRenderMath().catch(() => undefined);
    this.applyFilter();
    this.syncLevel();
  }

  private refresh(): void {
    // The outline itself becomes the active tab when clicked, so the note comes from the main area's most recent tab.
    const recent = this.app.workspace.getMostRecentLeaf()?.view;
    this.note = recent instanceof MarkdownView ? recent : null;
    if (this.note) this.watchDocumentScroll(this.note.contentEl.ownerDocument);
    const file = this.note?.file ?? null;
    const headings = file ? (this.app.metadataCache.getFileCache(file)?.headings ?? []) : [];

    // Typing in the body moves headings to new lines without changing their text, and then the rendered tree is kept.
    const signature = [file?.path, ...headings.map((heading) => `${heading.level} ${heading.heading}`)].join("\n");
    if (signature === this.signature) {
      for (const [index, item] of this.items.entries()) item.heading = headings[index] ?? item.heading;
    } else {
      this.signature = signature;
      this.buildTree(file, headings);
    }
    this.syncActive();
  }

  async onOpen(): Promise<void> {
    this.headerEl?.remove();
    this.contentEl.empty();
    this.signature = "";
    this.query = "";
    this.headerEl = createDiv("nav-header");
    this.buttonsEl = this.headerEl.createDiv("nav-buttons-container");
    this.levelEl = this.buttonsEl.createEl("input", { type: "range", cls: "structured-outline-level", attr: { step: 1, "aria-label": "Deepest heading level to show" } });
    this.treeEl = this.contentEl.createDiv("structured-outline");
    this.emptyEl = this.contentEl.createDiv({ cls: "pane-empty", text: "No headings found." });

    this.containerEl.insertBefore(this.headerEl, this.contentEl);
    for (const [icon, label, isCollapsed] of [["chevrons-up-down", "Expand all", false], ["chevrons-down-up", "Collapse all", true]] as const) {
      const buttonEl = this.buttonsEl.createDiv({ cls: "clickable-icon nav-action-button", attr: { "aria-label": label } });
      setIcon(buttonEl, icon);
      buttonEl.addEventListener("click", () => {
        for (const item of this.items) {
          if (item.childrenEl) this.setCollapsed(item, isCollapsed);
        }
        this.syncLevel();
        this.syncActive();
      });
    }
    this.levelEl.addEventListener("input", () => {
      this.showLevel(this.levelEl.valueAsNumber);
      this.syncActive();
    });
    new SearchComponent(this.headerEl).setPlaceholder("Filter headings...").onChange((value) => {
      this.query = value.trim().toLowerCase();
      this.applyFilter();
      this.syncActive();
    });

    this.app.dragManager?.handleDrop?.(this.treeEl, (evt, dragged, isOver) => {
      const drop = dragged.source === VIEW_TYPE ? this.findDrop(evt, dragged.item) : null;
      if (!drop) return null;
      if (!isOver) void this.dropSection(dragged.item, drop.target, drop.place);
      return { dropEffect: "move", hoverEl: drop.target.el, hoverClass: `is-drop-${drop.place}` };
    });

    // A refresh renders math, so MathJax loads before any event can ask for one.
    try {
      await loadMathJax();
    } catch {
      // Render headings without MathJax if loading fails.
    }
    const { workspace, metadataCache, vault } = this.app;
    this.registerEvent(workspace.on("active-leaf-change", () => this.refresh()));
    this.registerEvent(workspace.on("file-open", () => this.refresh()));
    this.registerEvent(workspace.on("layout-change", () => this.refresh()));
    this.registerEvent(workspace.on("window-open", (_win, windowObj) => {
      this.watchDocumentScroll(windowObj.document);
    }));
    this.registerEvent(metadataCache.on("changed", (file) => {
      if (file === this.note?.file) this.refresh();
    }));
    this.registerEvent(vault.on("rename", (file, oldPath) => {
      const existing = this.collapsedKeys.get(oldPath);
      if (existing) {
        this.collapsedKeys.set(file.path, existing);
        this.collapsedKeys.delete(oldPath);
      }
    }));
    this.registerEvent(vault.on("delete", (file) => {
      this.collapsedKeys.delete(file.path);
    }));

    this.watchDocumentScroll(document);
    workspace.iterateAllLeaves((leaf) => {
      this.watchDocumentScroll(leaf.view.containerEl.ownerDocument);
    });

    this.refresh();
  }

  async onClose(): Promise<void> {
    if (this.scrollRafId !== undefined) {
      window.cancelAnimationFrame(this.scrollRafId);
      this.scrollRafId = undefined;
    }
    this.trackedDocuments = new WeakSet<Document>();
    this.note = null;
    this.headerEl?.remove();
    this.contentEl.empty();
    this.items = [];
    this.activeItem = null;
    this.signature = "";
  }
}

function renderHeadingText(el: HTMLElement, source: string): void {
  for (const token of parseHeadingTokens(source)) {
    if (token.kind === "text") {
      el.appendText(token.value);
    } else if (token.kind === "code") {
      el.createEl("code", { text: token.value });
    } else {
      try {
        el.appendChild(renderMath(token.value, false));
      } catch {
        el.appendText(`$${token.value}$`);
      }
    }
  }
}

export default class StructuredOutlinePlugin extends Plugin {
  private async openView(): Promise<void> {
    const { workspace } = this.app;
    const leaf = workspace.getLeavesOfType(VIEW_TYPE)[0] ?? workspace.getRightLeaf(false);
    if (!leaf) return;
    await leaf.setViewState({ type: VIEW_TYPE, active: true });
    await workspace.revealLeaf(leaf);
  }

  async onload(): Promise<void> {
    this.registerView(VIEW_TYPE, (leaf) => new OutlineView(leaf));
    this.registerHoverLinkSource?.(VIEW_TYPE, { display: this.manifest.name, defaultMod: true });
    this.addCommand({ id: "open", name: "Open", callback: () => void this.openView() });

    // The tab is added to the right sidebar once, on first run. After that Obsidian restores it with the layout, and closing it is respected.
    if ((await this.loadData()) === null) {
      await this.saveData({ hasOpened: true });
      this.app.workspace.onLayoutReady(() => void this.openView());
    }
  }
}
