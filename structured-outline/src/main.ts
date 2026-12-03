import { finishRenderMath, ItemView, loadMathJax, MarkdownView, Plugin, renderMath, SearchComponent, setIcon, type HeadingCache, type TFile } from "obsidian";

const VIEW_TYPE = "structured-outline";

interface OutlineItem {
  heading: HeadingCache;
  key: string;
  parent: OutlineItem | null;
  el: HTMLElement;
  selfEl: HTMLElement;
  childrenEl: HTMLElement | null;
}

class OutlineView extends ItemView {
  private note: MarkdownView | null = null;
  private items: OutlineItem[] = [];
  private signature = "";
  private activeItem: OutlineItem | null = null;
  private collapsedKeys = new Map<string, Set<string>>();
  private query = "";
  private jumpedAt = 0;
  private headerEl = createDiv("nav-header");
  private treeEl = this.contentEl.createDiv("structured-outline");
  private emptyEl = this.contentEl.createDiv({ cls: "pane-empty", text: "No headings found." });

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

  private setCollapsed(item: OutlineItem, isCollapsed: boolean): void {
    item.el.toggleClass("is-collapsed", isCollapsed);
    const path = this.note?.file?.path;
    if (path === undefined) return;
    const keys = this.collapsedKeys.get(path) ?? new Set<string>();
    this.collapsedKeys.set(path, keys);
    if (isCollapsed) keys.add(item.key);
    else keys.delete(item.key);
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
      this.items.push(item);
      ancestors.push(item);
    }
    // MathJax collects the styles its output needs and adds them to the page in this one call.
    void finishRenderMath();
    this.applyFilter();
  }

  private refresh(): void {
    // The outline itself becomes the active tab when clicked, so the note comes from the main area's most recent tab.
    const recent = this.app.workspace.getMostRecentLeaf()?.view;
    this.note = recent instanceof MarkdownView ? recent : null;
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
    this.containerEl.insertBefore(this.headerEl, this.contentEl);
    const buttonsEl = this.headerEl.createDiv("nav-buttons-container");
    for (const [icon, label, isCollapsed] of [["chevrons-up-down", "Expand all", false], ["chevrons-down-up", "Collapse all", true]] as const) {
      const buttonEl = buttonsEl.createDiv({ cls: "clickable-icon nav-action-button", attr: { "aria-label": label } });
      setIcon(buttonEl, icon);
      buttonEl.addEventListener("click", () => {
        for (const item of this.items) {
          if (item.childrenEl) this.setCollapsed(item, isCollapsed);
        }
        this.syncActive();
      });
    }
    new SearchComponent(this.headerEl).setPlaceholder("Filter headings...").onChange((value) => {
      this.query = value.trim().toLowerCase();
      this.applyFilter();
      this.syncActive();
    });

    // A refresh renders math, so MathJax loads before any event can ask for one.
    await loadMathJax();
    const { workspace, metadataCache } = this.app;
    this.registerEvent(workspace.on("active-leaf-change", () => this.refresh()));
    this.registerEvent(workspace.on("file-open", () => this.refresh()));
    this.registerEvent(workspace.on("layout-change", () => this.refresh()));
    this.registerEvent(metadataCache.on("changed", (file) => {
      if (file === this.note?.file) this.refresh();
    }));
    // Scroll events do not bubble, so one capturing listener on the document hears the note's scroller in both editing and reading view.
    this.registerDomEvent(document, "scroll", (evt) => {
      if (evt.target instanceof Node && this.note?.contentEl.contains(evt.target)) this.syncActive();
    }, { capture: true });

    this.refresh();
  }

  async onClose(): Promise<void> {
    this.headerEl.remove();
  }
}

function renderHeadingText(el: HTMLElement, source: string): void {
  // Alternatives, in order: `code`, $$math$$, and $math$ under Obsidian's rules (no space inside either $, no digit after the closing one).
  const span = /(`+)(.+?)\1|\$\$(.+?)\$\$|(?<!\\)\$(?!\s)((?:\\.|[^$\\])+?)(?<!\s)\$(?!\d)/g;
  let end = 0;
  for (const match of source.matchAll(span)) {
    const [whole, , code, displayMath, inlineMath] = match;
    el.appendText(stripMarkup(source.slice(end, match.index)));
    if (code !== undefined) el.createEl("code", { text: code.trim() });
    else el.appendChild(renderMath(displayMath ?? inlineMath ?? "", false));
    end = match.index + whole.length;
  }
  el.appendText(stripMarkup(source.slice(end)));
}

function stripMarkup(text: string): string {
  return text
    .replace(/!?\[\[(?:[^\]|]*\|)?([^\]]+)\]\]/g, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<\/?[a-zA-Z][^>]*>/g, "")
    .replace(/(\*\*|__|~~|==)(.+?)\1/g, "$2")
    .replace(/(?<![\w\\])([*_])(.+?)\1(?!\w)/g, "$2")
    .replace(/\\([\\`*_{}[\]()#+\-.!$|~=<>])/g, "$1");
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
    this.addCommand({ id: "open", name: "Open", callback: () => void this.openView() });

    // The tab is added to the right sidebar once, on first run. After that Obsidian restores it with the layout, and closing it is respected.
    if ((await this.loadData()) === null) {
      await this.saveData({ hasOpened: true });
      this.app.workspace.onLayoutReady(() => void this.openView());
    }
  }
}
