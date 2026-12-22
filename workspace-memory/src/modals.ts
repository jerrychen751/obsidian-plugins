import { Modal, prepareFuzzySearch, renderResults, Setting, SuggestModal, type SearchResult } from "obsidian";
import type WorkspaceMemoryPlugin from "./main";

interface Row {
  name: string;
  // Where the typed text matches the name, or null when nothing is typed.
  match: SearchResult | null;
  // The typed text is not a workspace yet, and choosing the row saves the open tabs under that name.
  isNew: boolean;
}

export class SwitcherModal extends SuggestModal<Row> {
  constructor(
    private plugin: WorkspaceMemoryPlugin,
    // The status bar item that opened the switcher, which then appears right above it.
    private anchorEl?: HTMLElement,
  ) {
    super(plugin.app);
    this.modalEl.addClass("workspace-memory-switcher");
    this.setPlaceholder("Type a workspace name...");
    this.setInstructions([
      { command: "↵", purpose: "switch" },
      { command: "alt ↵", purpose: "save and switch" },
      { command: "shift ↵", purpose: "save" },
      { command: "ctrl ↵", purpose: "rename" },
      { command: "shift ⌫", purpose: "delete" },
    ]);
    // Enter on its own is Obsidian's. Every key ends up in onChooseSuggestion, which tells them apart by the event.
    for (const [modifier, key] of [["Alt", "Enter"], ["Shift", "Enter"], ["Ctrl", "Enter"], ["Shift", "Backspace"], ["Shift", "Delete"]] as const) {
      this.scope.register([modifier], key, (evt) => {
        this.selectActiveSuggestion(evt);
        return false;
      });
    }
  }

  onOpen(): void {
    void super.onOpen();
    if (this.anchorEl) {
      const { right, top } = this.anchorEl.getBoundingClientRect();
      this.containerEl.addClass("workspace-memory-anchored");
      this.modalEl.setCssStyles({ right: `${window.innerWidth - right}px`, bottom: `${window.innerHeight - top + 8}px` });
    }
  }

  getSuggestions(query: string): Row[] {
    const { active, names } = this.plugin;
    const typed = query.trim();
    if (typed === "") {
      // The first row is the selected one, so saving, renaming and deleting start at the active workspace.
      return names.sort((a, b) => Number(b === active) - Number(a === active)).map((name) => ({ name, match: null, isNew: false }));
    }
    const search = prepareFuzzySearch(typed);
    const rows: Row[] = [];
    for (const name of names) {
      const match = search(name);
      if (match) rows.push({ name, match, isNew: false });
    }
    rows.sort((a, b) => b.match!.score - a.match!.score);
    if (!names.includes(typed)) rows.push({ name: typed, match: null, isNew: true });
    return rows;
  }

  renderSuggestion(row: Row, el: HTMLElement): void {
    if (row.isNew) {
      el.setText(`Save as new workspace: ${row.name}`);
      return;
    }
    if (row.match) renderResults(el, row.name, row.match);
    else el.setText(row.name);
    if (row.name === this.plugin.active) el.createSpan({ cls: "flair mod-pop", text: "Active" });
  }

  onChooseSuggestion(row: Row, evt: MouseEvent | KeyboardEvent): void {
    const { plugin } = this;
    const reopen = (): void => new SwitcherModal(plugin, this.anchorEl).open();
    if (evt.shiftKey && evt instanceof KeyboardEvent && evt.key !== "Enter") {
      if (!row.isNew) new DeleteModal(plugin, row.name, reopen).open();
    } else if (evt.shiftKey || row.isNew) {
      plugin.save(this.inputEl.value.trim() || row.name);
    } else if (evt.ctrlKey) {
      new RenameModal(plugin, row.name, reopen).open();
    } else {
      if (evt.altKey && plugin.active) plugin.save(plugin.active);
      plugin.switchTo(row.name);
    }
  }
}

class RenameModal extends Modal {
  constructor(plugin: WorkspaceMemoryPlugin, oldName: string, onDone: () => void) {
    super(plugin.app);
    this.setTitle(`Rename ${oldName}`);
    let newName = oldName;
    const row = new Setting(this.contentEl).setName("New name");
    const errorEl = row.descEl;
    const submit = async (): Promise<void> => {
      const name = newName.trim();
      if (name !== oldName && plugin.names.includes(name)) {
        errorEl.setText("Another workspace already has this name.");
        return;
      }
      if (name !== "" && name !== oldName) await plugin.rename(oldName, name);
      this.close();
      onDone();
    };
    row.addText((text) => {
      text.setValue(oldName).onChange((value) => (newName = value));
      text.inputEl.select();
    });
    this.scope.register([], "Enter", (evt) => {
      if (!evt.isComposing) void submit();
      return false;
    });
    new Setting(this.contentEl).addButton((button) => button.setButtonText("Rename").setCta().onClick(submit));
  }
}

class DeleteModal extends Modal {
  constructor(plugin: WorkspaceMemoryPlugin, name: string, onDone: () => void) {
    super(plugin.app);
    this.setTitle(`Delete ${name}?`);
    this.setContent("This deletes the saved tabs and panes. Your notes stay.");
    const finish = (): void => {
      this.close();
      onDone();
    };
    new Setting(this.contentEl)
      .addButton((button) => button.setButtonText("Cancel").onClick(finish))
      .addButton((button) =>
        button
          .setButtonText("Delete")
          .setWarning()
          .onClick(async () => {
            await plugin.remove(name);
            finish();
          }),
      );
  }
}
