import { Component, debounce, FileView, MarkdownView, type App, type WorkspaceLeaf } from "obsidian";
import { rewriteKeys, type Position, type Positions } from "./positions";

const SETTLE_MS = 2500; // keep re-applying for this long after the first time (the editor and PDFs lay out in steps)
const SAVE_MS = 60000; // while positions keep changing, write them to disk at most this often

interface PendingRestore extends Position {
  // When the position was first applied, or 0 while the tab has not been on screen.
  firstApplied: number;
}

export class ScrollMemory extends Component {
  private pending = new Map<WorkspaceLeaf, PendingRestore>();
  private isDirty = false; // some positions are not on disk yet
  // Positions are served from memory, and the disk only matters across restarts. Every write also makes iCloud sync the file again, so this waits SAVE_MS after the first unsaved change, however long the scrolling goes on.
  private persist = debounce(() => void this.flush(), SAVE_MS);

  constructor(
    private app: App,
    private positions: Positions,
    // The workspace that the tabs on screen belong to, or null while they are being swapped.
    private current: string | null,
    private write: (positions: Positions) => Promise<void>,
  ) {
    super();
  }

  onload(): void {
    const { workspace, vault } = this.app;
    const capture = debounce(() => this.capture(), 400, true);
    this.registerDomEvent(document, "scroll", () => capture(), { capture: true });
    // Any input from the user stops the re-applying, so it never fights them for the scroll position.
    for (const type of ["wheel", "keydown", "pointerdown"] as const) {
      this.registerDomEvent(document, type, () => {
        for (const [leaf, { firstApplied }] of this.pending) if (firstApplied) this.pending.delete(leaf);
      }, { capture: true });
    }
    this.registerEvent(workspace.on("layout-change", () => this.applyPending()));
    this.registerEvent(workspace.on("active-leaf-change", () => this.applyPending()));
    // Renaming or moving a folder fires this for every file in it too.
    this.registerEvent(vault.on("rename", (file, oldPath) => {
      this.rewriteKeys((name, path) => [name, path === oldPath ? file.path : path]);
    }));
    // Obsidian waits for the promises in tasks before it quits, so the last positions reach the disk.
    this.registerEvent(workspace.on("quit", (tasks) => {
      this.capture();
      tasks.addPromise(this.flush());
    }));
    this.restore();
  }

  onunload(): void {
    this.capture();
    this.pending.clear(); // the timers that are still running find nothing to scroll
    void this.flush();
    this.persist.cancel();
  }

  // Call right before the tabs on screen are swapped for those of another workspace.
  prepareSwitch(): void {
    this.capture();
    void this.flush();
    this.pending.clear();
    this.current = null;
  }

  // Call once the tabs of a workspace are on screen.
  finishSwitch(name: string): void {
    this.current = name;
    this.restore();
  }

  // The tabs on screen now belong to another workspace without having been swapped, because they were saved under its name.
  adopt(name: string): void {
    if (this.current === null || name === this.current) return;
    // capture skips the tabs in the background, so their positions are copied over from the old name.
    for (const [, key] of this.listTabs()) {
      const position = this.positions[key];
      if (position) this.positions[name + key.slice(this.current.length)] = position;
    }
    this.current = name;
    this.isDirty = true;
    this.capture();
  }

  renameWorkspace(oldName: string, newName: string): void {
    if (this.current === oldName) this.current = newName;
    this.rewriteKeys((name, path) => [name === oldName ? newName : name, path]);
  }

  deleteWorkspace(deletedName: string): void {
    this.rewriteKeys((name, path) => (name === deletedName ? null : [name, path]));
  }

  private rewriteKeys(change: Parameters<typeof rewriteKeys>[1]): void {
    if (!rewriteKeys(this.positions, change)) return;
    this.isDirty = true;
    this.persist();
  }

  private async flush(): Promise<void> {
    if (!this.isDirty) return;
    this.isDirty = false;
    try {
      await this.write(this.positions);
    } catch (error) {
      console.error("Workspace Memory could not save the scroll positions", error);
      this.isDirty = true;
    }
  }

  // Every tab with a file outside the sidebars, together with its key.
  private listTabs(): [WorkspaceLeaf, string][] {
    const { workspace } = this.app;
    const tabs: [WorkspaceLeaf, string][] = [];
    const seen: Record<string, number> = {};
    workspace.iterateAllLeaves((leaf) => {
      // The outline and backlinks in the sidebars also report the open file.
      const root = leaf.getRoot();
      if (root === workspace.leftSplit || root === workspace.rightSplit) return;
      const path = leaf.view instanceof FileView ? leaf.view.file?.path : leaf.getViewState().state?.file;
      if (typeof path !== "string") return;
      seen[path] = (seen[path] ?? 0) + 1;
      tabs.push([leaf, `${this.current}::${path}::${seen[path]}`]);
    });
    return tabs;
  }

  private isLoaded(leaf: WorkspaceLeaf): boolean {
    return !leaf.isDeferred && leaf.view.getViewType() !== "empty" && leaf.view.containerEl.isConnected;
  }

  private findScroller({ view }: WorkspaceLeaf): HTMLElement | null {
    const { containerEl } = view;
    // A note keeps its editor and its reading view on the page at the same time, and shows one of them.
    const isReading = view instanceof MarkdownView && view.getMode() === "preview";
    return containerEl.querySelector<HTMLElement>(isReading ? ".markdown-preview-view" : ".cm-scroller")
      ?? containerEl.querySelector<HTMLElement>(".pdf-viewer-container, .markdown-preview-view");
  }

  // Obsidian's own position in lines, which holds even though the editor only guesses the height of lines it has not drawn.
  private getScrollLine({ view }: WorkspaceLeaf): number | undefined {
    const { scroll } = view.getEphemeralState();
    return typeof scroll === "number" ? scroll : undefined;
  }

  private capture(): void {
    if (this.current === null) return;
    for (const [leaf, key] of this.listTabs()) {
      if (this.pending.has(leaf) || !this.isLoaded(leaf)) continue;
      const el = this.findScroller(leaf);
      if (el?.clientHeight === 0) continue; // a tab in the background keeps its last position
      let position: Position;
      if (leaf.view instanceof MarkdownView) {
        const line = this.getScrollLine(leaf);
        if (line === undefined) continue;
        position = { line };
      } else if (el) {
        position = { top: el.scrollTop };
      } else {
        try {
          position = { e: JSON.parse(JSON.stringify(leaf.view.getEphemeralState())) };
        } catch {
          position = { e: {} }; // the state of some views refers to itself
        }
      }
      // Only a real change counts, since every change ends in a write.
      if (JSON.stringify(this.positions[key]) === JSON.stringify(position)) continue;
      this.positions[key] = position;
      this.isDirty = true;
    }
    if (this.isDirty) this.persist();
  }

  private restore(): void {
    this.pending.clear();
    for (const [leaf, key] of this.listTabs()) {
      const position = this.positions[key];
      if (position) this.pending.set(leaf, { ...position, firstApplied: 0 });
    }
    for (let delay = 50; delay <= 6000; delay += 250) window.setTimeout(() => this.applyPending(), delay);
  }

  private applyPending(): void {
    const now = Date.now();
    for (const [leaf, pending] of this.pending) {
      if (!leaf.view.containerEl.isConnected && !leaf.isDeferred) {
        this.pending.delete(leaf);
        continue;
      }
      if (!this.isLoaded(leaf)) continue; // Obsidian loads a tab in the background once it is opened
      const el = this.findScroller(leaf);
      if (!el) {
        this.pending.delete(leaf);
        if (pending.e && Object.keys(pending.e).length > 0) leaf.view.setEphemeralState(pending.e);
        continue;
      }
      if (el.clientHeight === 0) continue; // not on screen yet

      if (!pending.firstApplied) {
        pending.firstApplied = now;
        for (let delay = 100; delay <= SETTLE_MS + 200; delay += 200) window.setTimeout(() => this.applyPending(), delay);
      }
      if (leaf.view instanceof MarkdownView && pending.line !== undefined) {
        const line = this.getScrollLine(leaf);
        if (line === undefined || Math.abs(line - pending.line) > 0.5) leaf.view.setEphemeralState({ scroll: pending.line });
      } else if (pending.top !== undefined && Math.abs(el.scrollTop - pending.top) > 2) {
        el.scrollTop = pending.top;
      }
      if (now - pending.firstApplied > SETTLE_MS) this.pending.delete(leaf);
    }
  }
}
