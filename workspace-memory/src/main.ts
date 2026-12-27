import { Notice, Platform, Plugin, setIcon, type App } from "obsidian";
import { SwitcherModal } from "./modals";
import { isValidWorkspaceName, sanitizePositions } from "./positions";
import { ScrollMemory } from "./scroll-memory";

// The open folders of the file explorer are kept with each layout, in a field that Obsidian ignores.
const FOLDERS_FIELD = "workspace-memory:open-folders";
// The key under which the file explorer itself remembers its open folders.
const EXPLORER_KEY = "file-explorer-unfold";
const LAYOUT_WAIT_MS = 10_000;

// Obsidian's own Workspaces plugin, which stores the layouts. It is not in the public types.
interface CoreWorkspaces {
  workspaces: Record<string, Record<string, unknown>>;
  activeWorkspace: string;
  saveWorkspace(name: string): void;
  setActiveWorkspace(name: string): void;
  loadWorkspace(name: string): Promise<void>;
  deleteWorkspace(name: string): Promise<void>;
  saveData(): Promise<void>;
}

interface Hotkey {
  modifiers: string[];
  key: string;
}

declare module "obsidian" {
  interface App {
    internalPlugins?: { getEnabledPluginById?(id: "workspaces"): CoreWorkspaces | null };
    hotkeyManager?: {
      getHotkeys?(command: string): Hotkey[] | undefined;
      setHotkeys?(command: string, hotkeys: Hotkey[]): void;
      removeHotkeys?(command: string): void;
      save?(): Promise<void>;
    };
  }
}

function isCoreWorkspaces(value: unknown): value is CoreWorkspaces {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<CoreWorkspaces>;
  return (
    typeof candidate.workspaces === "object" &&
    candidate.workspaces !== null &&
    typeof candidate.saveWorkspace === "function" &&
    typeof candidate.setActiveWorkspace === "function" &&
    typeof candidate.loadWorkspace === "function" &&
    typeof candidate.deleteWorkspace === "function" &&
    typeof candidate.saveData === "function"
  );
}

export default class WorkspaceMemoryPlugin extends Plugin {
  private core: CoreWorkspaces | undefined;
  private scroll: ScrollMemory | undefined;
  private statusEl: HTMLElement | undefined;
  private nameEl: HTMLElement | undefined;
  private loadCommands = new Set<string>();
  private isUnloaded = false;
  private switchGeneration = 0;
  private switchChain: Promise<void> = Promise.resolve();

  get active(): string {
    return this.core?.activeWorkspace ?? "";
  }

  get names(): string[] {
    if (!this.core) return [];
    return Object.keys(this.core.workspaces).sort((a, b) => a.localeCompare(b));
  }

  hasWorkspace(name: string): boolean {
    return this.core !== undefined && Object.hasOwn(this.core.workspaces, name);
  }

  save(name: string): void {
    const trimmed = name.trim();
    if (!this.core || !isValidWorkspaceName(trimmed)) {
      new Notice("Choose a valid workspace name.");
      return;
    }
    this.core.saveWorkspace(trimmed);
    this.core.setActiveWorkspace(trimmed);
    new Notice(`Saved workspace: ${trimmed}`);
  }

  switchTo(name: string): void {
    if (!this.core || !this.hasWorkspace(name)) return;
    void this.core.loadWorkspace(name);
  }

  remove(name: string): Promise<void> {
    if (!this.core || !this.hasWorkspace(name)) return Promise.resolve();
    return this.core.deleteWorkspace(name);
  }

  async rename(oldName: string, newName: string): Promise<void> {
    const trimmed = newName.trim();
    if (!this.core || oldName === trimmed || !isValidWorkspaceName(trimmed)) return;
    const { workspaces } = this.core;
    if (!Object.hasOwn(workspaces, oldName) || Object.hasOwn(workspaces, trimmed)) return;
    workspaces[trimmed] = workspaces[oldName]!;
    delete workspaces[oldName];
    if (this.active === oldName) this.core.activeWorkspace = trimmed;
    await this.core.saveData();
    this.scroll?.renameWorkspace(oldName, trimmed);

    // The shortcut of a workspace belongs to its load command, and that command is about to get a new id.
    const hotkeyManager = this.app.hotkeyManager;
    const hotkeys = hotkeyManager?.getHotkeys?.(this.getCommandId(oldName));
    if (hotkeys && hotkeyManager?.setHotkeys && hotkeyManager?.removeHotkeys) {
      hotkeyManager.setHotkeys(this.getCommandId(trimmed), hotkeys);
      hotkeyManager.removeHotkeys(this.getCommandId(oldName));
      await hotkeyManager.save?.();
    }
    this.refresh();
  }

  private getCommandId(name: string): string {
    return `${this.manifest.id}:load:${name}`;
  }

  private readLocalStorage(key: string): unknown {
    try {
      const storageApp = this.app as App & { loadLocalStorage?: (name: string) => unknown };
      return storageApp.loadLocalStorage?.(key);
    } catch {
      return undefined;
    }
  }

  private writeLocalStorage(key: string, value: unknown): void {
    try {
      const storageApp = this.app as App & { saveLocalStorage?: (name: string, data: unknown) => void };
      storageApp.saveLocalStorage?.(key, value);
    } catch {
      // Ignore unavailable localStorage on older hosts.
    }
  }

  // Brings the status bar and the load commands in line with the saved workspaces.
  private refresh(): void {
    this.nameEl?.setText(this.active || "No workspace");
    const names = this.names;
    for (const name of this.loadCommands) {
      if (!names.includes(name)) this.removeCommand(`load:${name}`);
    }
    for (const name of names) {
      if (!this.loadCommands.has(name)) this.addCommand({ id: `load:${name}`, name: `Load ${name}`, callback: () => this.switchTo(name) });
    }
    this.loadCommands = new Set(names);
  }

  // Obsidian's own dialog manages the same workspaces, so the extra work hangs on the functions that both use.
  private wrapCore(core: CoreWorkspaces, scroll: ScrollMemory): void {
    const { app } = this;
    const { saveWorkspace, loadWorkspace, deleteWorkspace, setActiveWorkspace } = core;
    const wrapped = {
      saveWorkspace: (name: string): void => {
        if (!isValidWorkspaceName(name)) return;
        saveWorkspace.call(core, name);
        const layout = Object.hasOwn(core.workspaces, name) ? core.workspaces[name] : undefined;
        if (layout) {
          const folders = this.readLocalStorage(EXPLORER_KEY);
          if (folders !== undefined) layout[FOLDERS_FIELD] = folders;
          void core.saveData();
        }
        this.refresh();
      },
      loadWorkspace: (name: string): Promise<void> => {
        if (!Object.hasOwn(core.workspaces, name)) return Promise.resolve();
        const myGeneration = ++this.switchGeneration;
        const runSwitch = async (): Promise<void> => {
          if (this.isUnloaded || myGeneration !== this.switchGeneration) return;
          const layout = Object.hasOwn(core.workspaces, name) ? core.workspaces[name] : undefined;
          if (!layout) return;
          // Obsidian ignores a new layout while it is still building the last one, yet marks its workspace as active.
          const deadline = Date.now() + LAYOUT_WAIT_MS;
          while (!app.workspace.layoutReady) {
            if (this.isUnloaded || myGeneration !== this.switchGeneration || Date.now() >= deadline) return;
            await sleep(50);
          }
          if (this.isUnloaded || myGeneration !== this.switchGeneration) return;
          if (Object.hasOwn(layout, FOLDERS_FIELD) && layout[FOLDERS_FIELD] !== undefined) {
            this.writeLocalStorage(EXPLORER_KEY, layout[FOLDERS_FIELD]);
          }
          scroll.prepareSwitch();
          try {
            const loaded = loadWorkspace.call(core, name);
            this.refresh();
            await loaded;
          } finally {
            if (!this.isUnloaded) scroll.finishSwitch(core.activeWorkspace || name);
          }
        };
        const next = this.switchChain.catch(() => undefined).then(runSwitch);
        this.switchChain = next;
        return next;
      },
      deleteWorkspace: async (name: string): Promise<void> => {
        await deleteWorkspace.call(core, name);
        if (core.activeWorkspace === name) core.setActiveWorkspace("");
        scroll.deleteWorkspace(name);
        const hotkeyManager = app.hotkeyManager;
        if (hotkeyManager?.getHotkeys?.(this.getCommandId(name)) && hotkeyManager.removeHotkeys) {
          hotkeyManager.removeHotkeys(this.getCommandId(name));
          await hotkeyManager.save?.();
        }
        this.refresh();
      },
      setActiveWorkspace: (name: string): void => {
        // Obsidian calls this after it saved the tabs on screen under another name.
        scroll.adopt(name);
        setActiveWorkspace.call(core, name);
        this.refresh();
      },
    };
    Object.assign(core, wrapped);
    this.register(() => {
      // Another plugin may have wrapped these since, and putting the originals back would remove its wrap.
      if (core.saveWorkspace === wrapped.saveWorkspace) core.saveWorkspace = saveWorkspace;
      if (core.loadWorkspace === wrapped.loadWorkspace) core.loadWorkspace = loadWorkspace;
      if (core.deleteWorkspace === wrapped.deleteWorkspace) core.deleteWorkspace = deleteWorkspace;
      if (core.setActiveWorkspace === wrapped.setActiveWorkspace) core.setActiveWorkspace = setActiveWorkspace;
    });
  }

  private addStatusBar(): void {
    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass("mod-clickable");
    this.statusEl.setAttrs({ "aria-label": "Switch workspace\nShift-click to save it", "data-tooltip-position": "top" });
    setIcon(this.statusEl.createSpan("status-bar-item-icon"), "lucide-layout");
    this.nameEl = this.statusEl.createSpan("workspace-memory-name");
    this.statusEl.addEventListener("click", (evt) => {
      if (evt.shiftKey && this.active) this.save(this.active);
      else new SwitcherModal(this, this.statusEl).open();
    });
  }

  async onload(): Promise<void> {
    this.isUnloaded = false;
    const rawData: unknown = await this.loadData();
    this.app.workspace.onLayoutReady(() => {
      if (this.isUnloaded) return;
      const core = this.app.internalPlugins?.getEnabledPluginById?.("workspaces");
      if (!isCoreWorkspaces(core)) {
        new Notice("Workspace Memory: turn on the core Workspaces plugin, then reload this plugin.");
        return;
      }
      this.core = core;
      const { positions, migrated } = sanitizePositions(rawData, new Set(Object.keys(core.workspaces)));
      if (migrated) void this.saveData(positions);
      const scroll = this.addChild(new ScrollMemory(this.app, positions, core.activeWorkspace, (changed) => this.saveData(changed)));
      this.scroll = scroll;
      if (Platform.isMobile) {
        this.addRibbonIcon("lucide-layout", "Switch workspace", () => new SwitcherModal(this).open());
      } else {
        this.addStatusBar();
      }
      this.wrapCore(core, scroll);
      this.refresh();
      this.addCommand({ id: "open", name: "Open switcher", callback: () => new SwitcherModal(this).open() });
      this.addCommand({
        id: "next",
        name: "Go to next workspace",
        callback: () => {
          const { names } = this;
          const next = names[(names.indexOf(this.active) + 1) % names.length];
          if (next !== undefined) this.switchTo(next);
        },
      });
    });
  }

  onunload(): void {
    this.isUnloaded = true;
    this.switchGeneration++;
  }
}
