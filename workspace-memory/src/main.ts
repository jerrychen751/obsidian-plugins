import { Notice, Plugin, setIcon } from "obsidian";
import { SwitcherModal } from "./modals";
import type { Positions } from "./positions";
import { ScrollMemory } from "./scroll-memory";

// The open folders of the file explorer are kept with each layout, in a field that Obsidian ignores.
const FOLDERS_FIELD = "workspace-memory:open-folders";
// The key under which the file explorer itself remembers its open folders.
const EXPLORER_KEY = "file-explorer-unfold";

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
    internalPlugins: { getEnabledPluginById(id: "workspaces"): CoreWorkspaces | null };
    hotkeyManager: {
      getHotkeys(command: string): Hotkey[] | undefined;
      setHotkeys(command: string, hotkeys: Hotkey[]): void;
      removeHotkeys(command: string): void;
      save(): Promise<void>;
    };
  }
}

export default class WorkspaceMemoryPlugin extends Plugin {
  private core!: CoreWorkspaces;
  private scroll!: ScrollMemory;
  private statusEl!: HTMLElement;
  private nameEl!: HTMLElement;
  private loadCommands = new Set<string>();

  get active(): string {
    return this.core.activeWorkspace;
  }

  get names(): string[] {
    return Object.keys(this.core.workspaces).sort((a, b) => a.localeCompare(b));
  }

  save(name: string): void {
    this.core.saveWorkspace(name);
    this.core.setActiveWorkspace(name);
    new Notice(`Saved workspace: ${name}`);
  }

  switchTo(name: string): void {
    void this.core.loadWorkspace(name);
  }

  remove(name: string): Promise<void> {
    return this.core.deleteWorkspace(name);
  }

  async rename(oldName: string, newName: string): Promise<void> {
    const { workspaces } = this.core;
    workspaces[newName] = workspaces[oldName]!;
    delete workspaces[oldName];
    if (this.active === oldName) this.core.activeWorkspace = newName;
    await this.core.saveData();
    this.scroll.renameWorkspace(oldName, newName);

    // The shortcut of a workspace belongs to its load command, and that command is about to get a new id.
    const { hotkeyManager } = this.app;
    const hotkeys = hotkeyManager.getHotkeys(this.getCommandId(oldName));
    if (hotkeys) {
      hotkeyManager.setHotkeys(this.getCommandId(newName), hotkeys);
      hotkeyManager.removeHotkeys(this.getCommandId(oldName));
      await hotkeyManager.save();
    }
    this.refresh();
  }

  private getCommandId(name: string): string {
    return `${this.manifest.id}:load:${name}`;
  }

  // Brings the status bar and the load commands in line with the saved workspaces.
  private refresh(): void {
    this.nameEl.setText(this.active || "No workspace");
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
  private wrapCore(): void {
    const { app, core, scroll } = this;
    const { saveWorkspace, loadWorkspace, deleteWorkspace, setActiveWorkspace } = core;
    const wrapped = {
      saveWorkspace: (name: string): void => {
        saveWorkspace.call(core, name);
        core.workspaces[name]![FOLDERS_FIELD] = app.loadLocalStorage(EXPLORER_KEY);
        void core.saveData();
        this.refresh();
      },
      loadWorkspace: async (name: string): Promise<void> => {
        const layout = core.workspaces[name];
        if (!layout) return;
        // Obsidian ignores a new layout while it is still building the last one, yet marks its workspace as active.
        while (!app.workspace.layoutReady) await sleep(50);
        if (layout[FOLDERS_FIELD]) app.saveLocalStorage(EXPLORER_KEY, layout[FOLDERS_FIELD]);
        scroll.prepareSwitch();
        const loaded = loadWorkspace.call(core, name);
        this.refresh();
        await loaded;
        scroll.finishSwitch(name);
      },
      deleteWorkspace: async (name: string): Promise<void> => {
        await deleteWorkspace.call(core, name);
        if (core.activeWorkspace === name) core.setActiveWorkspace("");
        scroll.deleteWorkspace(name);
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
    const positions = ((await this.loadData()) ?? {}) as Positions;
    this.app.workspace.onLayoutReady(() => {
      const core = this.app.internalPlugins.getEnabledPluginById("workspaces");
      if (!core) {
        new Notice("Workspace Memory: turn on the core Workspaces plugin, then turn this plugin off and on.");
        return;
      }
      this.core = core;
      this.scroll = this.addChild(new ScrollMemory(this.app, positions, core.activeWorkspace, (changed) => this.saveData(changed)));
      this.addStatusBar();
      this.wrapCore();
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
}
