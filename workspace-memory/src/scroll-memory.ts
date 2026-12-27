import { Component, debounce, FileView, MarkdownView, type App, type WorkspaceLeaf } from "obsidian";
import { makePositionKey, MAX_EPHEMERAL_JSON_CHARS, parsePositionKey, rewriteKeys, type Position, type Positions } from "./positions";

const SETTLE_MS = 2500; // keep re-applying for this long after the first time (the editor and PDFs lay out in steps)
const RESTORE_TIMEOUT_MS = 10_000; // drop unmounted tabs after this long so pending never leaks
const SAVE_MS = 60_000; // while positions keep changing, write them to disk at most this often

interface PendingRestore extends Position {
  // When the position was first applied, or 0 while the tab has not been on screen.
  firstApplied: number;
}

export class ScrollMemory extends Component {
  private pending = new Map<WorkspaceLeaf, PendingRestore>();
  private timers = new Set<number>();
  private trackedDocuments = new WeakSet<Document>();
  private restoreStartedAt = 0;
  private isDirty = false; // some positions are not on disk yet
  private captureDebounced = debounce(() => this.capture(), 400, true);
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

  private registerWindowEvents(doc: Document): void {
    if (this.trackedDocuments.has(doc)) return;
    this.trackedDocuments.add(doc);
    this.registerDomEvent(doc, "scroll", () => this.captureDebounced(), { capture: true });
    // Any input from the user stops the re-applying, so it never fights them for the scroll position.
    for (const type of ["wheel", "keydown", "pointerdown"] as const) {
      this.registerDomEvent(doc, type, () => {
        for (const [leaf, { firstApplied }] of this.pending) if (firstApplied) this.pending.delete(leaf);
      }, { capture: true });
    }
  }

  private scheduleTimer(fn: () => void, delayMs: number): void {
    const id = window.setTimeout(() => {
      this.timers.delete(id);
      fn();
    }, delayMs);
    this.timers.add(id);
  }

  private clearTimers(): void {
    for (const id of this.timers) window.clearTimeout(id);
    this.timers.clear();
  }

  onload(): void {
    const { workspace, vault } = this.app;
    this.registerWindowEvents(document);
    workspace.iterateAllLeaves((leaf) => {
      this.registerWindowEvents(leaf.view.containerEl.ownerDocument);
    });
    this.registerEvent(workspace.on("window-open", (_win, windowObj) => {
      this.registerWindowEvents(windowObj.document);
    }));
    this.registerEvent(workspace.on("layout-change", () => this.applyPending()));
    this.registerEvent(workspace.on("active-leaf-change", () => this.applyPending()));
    // Renaming or moving a folder fires this for every file in it too.
    this.registerEvent(vault.on("rename", (file, oldPath) => {
      this.rewriteKeys((name, path) => [name, path === oldPath ? file.path : path]);
    }));
    this.registerEvent(vault.on("delete", (file) => {
      this.rewriteKeys((name, path) => (path === file.path ? null : [name, path]));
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
    this.clearTimers();
    this.pending.clear();
    this.trackedDocuments = new WeakSet<Document>();
    this.captureDebounced.cancel();
    void this.flush();
    this.persist.cancel();
  }

  // Call right before the tabs on screen are swapped for those of another workspace.
  prepareSwitch(): void {
    this.capture();
    void this.flush();
    this.clearTimers();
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
    if (name === "") {
      this.current = "";
      return;
    }
    const previous = this.current;
    // capture skips the tabs in the background, so their positions are copied over from the old name.
    for (const [, key] of this.listTabs()) {
      const position = this.positions[key];
      const parsed = parsePositionKey(key);
      if (position && parsed) {
        this.positions[makePositionKey(name, parsed[1], parsed[2])] = position;
      }
    }
    if (previous === "") {
      rewriteKeys(this.positions, (ws, path) => (ws === "" ? null : [ws, path]));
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
    if (this.current === deletedName) this.current = "";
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
    if (this.current === null) return [];
    const { workspace } = this.app;
    const tabs: [WorkspaceLeaf, string][] = [];
    const seen = new Map<string, number>();
    workspace.iterateAllLeaves((leaf) => {
      // The outline and backlinks in the sidebars also report the open file.
      const root = leaf.getRoot();
      if (root === workspace.leftSplit || root === workspace.rightSplit) return;
      const path = leaf.view instanceof FileView ? leaf.view.file?.path : leaf.getViewState().state?.file;
      if (typeof path !== "string") return;
      const count = (seen.get(path) ?? 0) + 1;
      seen.set(path, count);
      tabs.push([leaf, makePositionKey(this.current!, path, count)]);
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
          const serialized = JSON.stringify(leaf.view.getEphemeralState());
          if (serialized.length > MAX_EPHEMERAL_JSON_CHARS) continue;
          position = { e: JSON.parse(serialized) as Record<string, unknown> };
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
    this.clearTimers();
    this.pending.clear();
    this.restoreStartedAt = Date.now();
    for (const [leaf, key] of this.listTabs()) {
      const position = this.positions[key];
      if (position) this.pending.set(leaf, { ...position, firstApplied: 0 });
    }
    for (let delay = 50; delay <= 6000; delay += 250) this.scheduleTimer(() => this.applyPending(), delay);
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
        if (pending.line === undefined && pending.top === undefined) {
          this.pending.delete(leaf);
          if (pending.e && Object.keys(pending.e).length > 0) leaf.view.setEphemeralState(pending.e);
        } else if (now - this.restoreStartedAt > RESTORE_TIMEOUT_MS) {
          this.pending.delete(leaf);
        }
        continue;
      }
      if (el.clientHeight === 0) continue; // not on screen yet

      if (!pending.firstApplied) {
        pending.firstApplied = now;
        for (let delay = 100; delay <= SETTLE_MS + 200; delay += 200) this.scheduleTimer(() => this.applyPending(), delay);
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
