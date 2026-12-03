"use strict";
const { Plugin, Notice, debounce } = require("obsidian");

const SETTLE_MS = 2500;   // keep re-applying for this long after first apply (editor/PDF re-layout)
const GIVE_UP_MS = 15000; // stop waiting for a tab that never becomes visible (it stays queued until shown)
const SAVE_MS = 60000;    // while positions keep changing, write data.json at most this often

module.exports = class WorkspaceScrollMemory extends Plugin {
  async onload() {
    // store: "workspace::path::n" -> { line: scroll line (notes), top: pixelScrollTop (other views), e: ephemeralState (only for views without a scroller) }
    this.store = Object.assign({}, await this.loadData());
    this.pending = new Map(); // leaf -> { line, top, e, firstApplied, queued }
    this.dirty = false; // the store has changes that are not on disk yet
    // Positions are served from memory; disk only matters across restarts. Every write also makes
    // iCloud re-sync the file, so do not write after each scroll pause. No resetTimer: this fires
    // SAVE_MS after the first unsaved change, however long the scrolling goes on.
    this.persist = debounce(() => this.flush(), SAVE_MS);
    this.app.workspace.onLayoutReady(() => this.init());
  }

  init() {
    const wp = this.app.internalPlugins?.getPluginById?.("workspaces");
    this.ws = wp?.instance;
    if (!this.ws || !wp.enabled) {
      this.ws = null; // onunload saves only when there is a workspace to key the positions by
      new Notice("Workspace Scroll Memory: core Workspaces plugin is off.");
      return;
    }
    // Our own record of which workspace the tabs on screen belong to. Workspaces Plus
    // sets activeWorkspace to the new name before it swaps the layout, so we can't use that
    // when saving the outgoing tabs.
    this.current = this.ws.activeWorkspace || "";

    // Hook the actual layout swap. Both core Workspaces and Workspaces Plus go through it,
    // and it resolves once the new tabs exist.
    const self = this;
    const ws = this.app.workspace;
    const origChange = ws.changeLayout;
    ws.changeLayout = async function (...args) {
      self.captureAll();
      self.flush(); // the outgoing workspace's positions are final: put them on disk now
      self.pending.clear();
      const result = await origChange.apply(this, args);
      self.current = self.ws.activeWorkspace || "";
      self.queueRestore();
      return result;
    };
    this.register(() => { ws.changeLayout = origChange; });

    // Saving the layout under a new name makes the tabs on screen belong to that workspace with no layout
    // swap, so changeLayout never runs. Core Workspaces and Workspaces Plus both call setActiveWorkspace right
    // after such a save, and only then does current move. A save with no such call (a Workspaces Plus mode)
    // changes nothing, and neither does a save under an existing name, because Workspaces Plus may save while
    // activeWorkspace already names the workspace it is about to load.
    const wsPlugin = this.ws;
    const origSave = wsPlugin.saveWorkspace;
    const origSetActive = wsPlugin.setActiveWorkspace;
    let savedAsNew = null;
    const save = function (name, ...rest) {
      savedAsNew = Object.hasOwn(this.workspaces ?? {}, name) ? null : name;
      return origSave.call(this, name, ...rest);
    };
    const setActive = function (name, ...rest) {
      if (name === savedAsNew) {
        // captureAll skips tabs in the background, so their positions are copied over from the old name.
        for (const [, key] of self.leafEntries()) {
          if (self.store[key]) self.store[name + key.slice(self.current.length)] = self.store[key];
        }
        self.current = name;
        self.dirty = true;
        self.captureAll();
      }
      savedAsNew = null;
      return origSetActive.call(this, name, ...rest);
    };
    wsPlugin.saveWorkspace = save;
    wsPlugin.setActiveWorkspace = setActive;
    this.register(() => {
      // Another plugin may have wrapped these since, and putting the originals back would remove its wrap.
      if (wsPlugin.saveWorkspace === save) wsPlugin.saveWorkspace = origSave;
      if (wsPlugin.setActiveWorkspace === setActive) wsPlugin.setActiveWorkspace = origSetActive;
    });

    const capture = debounce(() => this.captureAll(), 400, true);
    this.registerDomEvent(document, "scroll", () => capture(), { capture: true });
    // Any real user input stops us from fighting the user for the scroll position.
    const release = () => {
      for (const [leaf, p] of this.pending) if (p.firstApplied) this.pending.delete(leaf);
    };
    this.registerDomEvent(document, "wheel", release, { capture: true });
    this.registerDomEvent(document, "keydown", release, { capture: true });
    this.registerDomEvent(document, "pointerdown", release, { capture: true });

    // Workspaces Plus renames a workspace with no save and no layout swap, and announces it with this event.
    this.registerEvent(ws.on("workspace-rename", (newName, oldName) => {
      for (const key of Object.keys(this.store)) {
        if (!key.startsWith(oldName + "::")) continue;
        this.store[newName + key.slice(oldName.length)] = this.store[key];
        delete this.store[key];
        this.dirty = true;
      }
      if (this.current === oldName) this.current = newName;
      if (this.dirty) this.persist();
    }));
    this.registerEvent(ws.on("layout-change", () => this.applyPending()));
    this.registerEvent(ws.on("active-leaf-change", () => this.applyPending()));
    // Obsidian waits for promises added to tasks before it quits, so the last positions reach disk.
    this.registerEvent(ws.on("quit", (tasks) => { this.captureAll(); tasks.addPromise(this.flush()); }));

    this.queueRestore(); // positions for whatever is open at startup
  }

  onunload() {
    if (this.ws) { this.captureAll(); this.flush(); }
    this.persist?.cancel?.(); // drop the pending timed save; flush() above already wrote
  }

  // Write the store to data.json, but only if it differs from what was last written.
  flush() {
    if (!this.dirty) return Promise.resolve();
    this.dirty = false;
    return this.saveData(this.store).catch(() => { this.dirty = true; });
  }

  leafEntries() {
    const out = [];
    const seen = {};
    const ws = this.app.workspace;
    ws.iterateAllLeaves((leaf) => {
      // skip sidebar panels (outline, backlinks) that also report the open file
      const root = leaf.getRoot?.();
      if (root && (root === ws.leftSplit || root === ws.rightSplit)) return;
      const path = leaf.view?.file?.path ?? leaf.getViewState()?.state?.file;
      if (!path) return;
      const n = (seen[path] = (seen[path] || 0) + 1); // same file open in two tabs
      out.push([leaf, `${this.current}::${path}::${n}`]);
    });
    return out;
  }

  isLive(leaf) {
    const v = leaf.view;
    return !leaf.isDeferred && v && v.getViewType() !== "empty" && v.containerEl?.isConnected;
  }

  scroller(leaf) {
    const c = leaf.view.containerEl;
    if (leaf.view.getMode?.() === "preview") return c.querySelector(".markdown-preview-view");
    return (
      c.querySelector(".cm-scroller") ||
      c.querySelector(".pdf-viewer-container") ||
      c.querySelector(".markdown-preview-view")
    );
  }

  captureAll() {
    if (!this.ws) return;
    for (const [leaf, key] of this.leafEntries()) {
      if (this.pending.has(leaf) || !this.isLive(leaf)) continue;
      const el = this.scroller(leaf);
      let rec;
      if (leaf.view.getViewType() === "markdown") {
        if (el && el.clientHeight === 0) continue; // hidden background tab: keep its last saved value
        // Obsidian's own line-based position: stable even though the editor only estimates
        // the pixel height of lines it hasn't drawn yet
        const line = leaf.view.getEphemeralState?.()?.scroll;
        if (typeof line !== "number") continue;
        rec = { line };
      } else if (el) {
        if (el.clientHeight === 0) continue;
        rec = { top: el.scrollTop };
      } else {
        let e = {};
        try { e = JSON.parse(JSON.stringify(leaf.view.getEphemeralState?.() || {})); } catch (_) {}
        rec = { e };
      }
      // Only a real change counts: an identical record must never cause a write.
      if (JSON.stringify(this.store[key]) === JSON.stringify(rec)) continue;
      this.store[key] = rec;
      this.dirty = true;
    }
    if (this.dirty) this.persist();
  }

  queueRestore() {
    this.pending.clear();
    for (const [leaf, key] of this.leafEntries()) {
      const rec = this.store[key];
      if (rec) this.pending.set(leaf, { line: rec.line, top: rec.top, e: rec.e, firstApplied: 0, queued: Date.now() });
    }
    for (let t = 50; t <= 6000; t += 250) window.setTimeout(() => this.applyPending(), t);
  }

  applyPending() {
    const now = Date.now();
    for (const [leaf, p] of this.pending) {
      if (!leaf.containerEl?.isConnected && !leaf.isDeferred) { this.pending.delete(leaf); continue; }
      if (!this.isLive(leaf)) continue; // background tab not loaded yet: wait until it's opened
      const el = this.scroller(leaf);

      if (!el) { // e.g. Excalidraw: let the view restore its own state
        try { if (p.e && Object.keys(p.e).length) leaf.view.setEphemeralState?.(p.e); } catch (_) {}
        this.pending.delete(leaf);
        continue;
      }
      if (el.clientHeight === 0) { // not visible yet
        if (!p.firstApplied && now - p.queued > GIVE_UP_MS) p.queued = now; // keep it queued
        continue;
      }
      if (typeof p.line === "number" && leaf.view.getViewType() === "markdown") {
        if (!p.firstApplied) {
          p.firstApplied = now;
          for (let t = 100; t <= SETTLE_MS + 200; t += 200) window.setTimeout(() => this.applyPending(), t);
        }
        const cur = leaf.view.getEphemeralState?.()?.scroll;
        if (typeof cur !== "number" || Math.abs(cur - p.line) > 0.5) {
          try { leaf.view.setEphemeralState({ scroll: p.line }); } catch (_) {}
        }
        if (now - p.firstApplied > SETTLE_MS) this.pending.delete(leaf);
        continue;
      }
      if (typeof p.top !== "number") { this.pending.delete(leaf); continue; }

      if (!p.firstApplied) {
        p.firstApplied = now;
        // a tab shown later gets its own settle window
        for (let t = 100; t <= SETTLE_MS + 200; t += 200) window.setTimeout(() => this.applyPending(), t);
      }
      // Re-apply while the editor/PDF finishes laying out, since it can reset to the top.
      if (Math.abs(el.scrollTop - p.top) > 2) el.scrollTop = p.top;
      if (now - p.firstApplied > SETTLE_MS) this.pending.delete(leaf);
    }
  }
};
