import { Modal, Platform, prepareFuzzySearch, renderResults, setIcon, Setting, SuggestModal, type SearchResult } from "obsidian";
import type WorkspaceMemoryPlugin from "./main";
import { isValidWorkspaceName } from "./positions";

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
    const isMac = Platform.isMacOS;
    this.setInstructions([
      { command: "↵", purpose: "switch" },
      { command: isMac ? "⌥ ↵" : "alt ↵", purpose: "save and switch" },
      { command: isMac ? "⇧ ↵" : "shift ↵", purpose: "save" },
      { command: isMac ? "⌃ ↵" : "ctrl ↵", purpose: "rename" },
      { command: isMac ? "⌘ ⇧ ⌫" : "ctrl shift ⌫", purpose: "delete" },
    ]);
    // Enter on its own is Obsidian's. Every key ends up in onChooseSuggestion, which tells them apart by the event.
    for (const [modifiers, key] of [
      [["Alt"], "Enter"],
      [["Shift"], "Enter"],
      [["Ctrl"], "Enter"],
      [["Mod", "Shift"], "Backspace"],
      [["Mod", "Shift"], "Delete"],
    ] as const) {
      this.scope.register([...modifiers], key, (evt) => {
        this.selectActiveSuggestion(evt);
        return false;
      });
    }
  }

  onOpen(): void {
    void super.onOpen();
    if (this.anchorEl) {
      const { right, top } = this.anchorEl.getBoundingClientRect();
      const maxModalWidth = Math.min(460, Math.max(260, window.innerWidth - 16));
      const clampedRight = Math.max(8, Math.min(window.innerWidth - maxModalWidth - 8, window.innerWidth - right));
      const clampedBottom = Math.max(8, Math.min(window.innerHeight - 120, window.innerHeight - top + 8));
      this.containerEl.addClass("workspace-memory-anchored");
      this.modalEl.setCssStyles({ right: `${clampedRight}px`, bottom: `${clampedBottom}px` });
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
    if (!names.includes(typed) && isValidWorkspaceName(typed)) rows.push({ name: typed, match: null, isNew: true });
    return rows;
  }

  renderSuggestion(row: Row, el: HTMLElement): void {
    el.addClass("workspace-memory-row");
    const labelEl = el.createSpan("workspace-memory-row-label");
    const nameEl = labelEl.createSpan("workspace-memory-row-name");
    if (row.isNew) {
      nameEl.setText(`Save as new workspace: ${row.name}`);
      return;
    }
    if (row.match) renderResults(nameEl, row.name, row.match);
    else nameEl.setText(row.name);
    if (row.name === this.plugin.active) labelEl.createSpan({ cls: "flair mod-pop", text: "Active" });

    const actionsEl = el.createSpan("workspace-memory-row-actions");
    const reopen = (): void => new SwitcherModal(this.plugin, this.anchorEl).open();
    const addAction = (icon: string, label: string, run: () => void, isDanger = false): void => {
      const btn = actionsEl.createEl("button", {
        cls: `clickable-icon workspace-memory-action${isDanger ? " is-danger" : ""}`,
        attr: { type: "button", "aria-label": label },
      });
      setIcon(btn, icon);
      btn.addEventListener("mousedown", (evt) => evt.stopPropagation());
      btn.addEventListener("click", (evt) => {
        evt.preventDefault();
        evt.stopPropagation();
        this.close();
        run();
      });
    };
    addAction("save", `Save ${row.name}`, () => this.plugin.save(row.name));
    addAction("pencil", `Rename ${row.name}`, () => new RenameModal(this.plugin, row.name, reopen).open());
    addAction("trash-2", `Delete ${row.name}`, () => new DeleteModal(this.plugin, row.name, reopen).open(), true);
  }

  onChooseSuggestion(row: Row, evt: MouseEvent | KeyboardEvent): void {
    const { plugin } = this;
    const reopen = (): void => new SwitcherModal(plugin, this.anchorEl).open();
    const isDeleteShortcut = evt instanceof KeyboardEvent && evt.shiftKey && (evt.metaKey || evt.ctrlKey) && (evt.key === "Backspace" || evt.key === "Delete");
    if (isDeleteShortcut) {
      if (!row.isNew) new DeleteModal(plugin, row.name, reopen).open();
    } else if (evt.shiftKey || row.isNew) {
      const targetName = this.inputEl.value.trim() || row.name;
      if (isValidWorkspaceName(targetName)) plugin.save(targetName);
    } else if (evt.ctrlKey && !evt.metaKey) {
      new RenameModal(plugin, row.name, reopen).open();
    } else {
      if (evt.altKey && plugin.active) plugin.save(plugin.active);
      plugin.switchTo(row.name);
    }
  }
}

class RenameModal extends Modal {
  private inputEl: HTMLInputElement | undefined;
  private isSubmitting = false;

  constructor(plugin: WorkspaceMemoryPlugin, oldName: string, onDone: () => void) {
    super(plugin.app);
    this.setTitle(`Rename ${oldName}`);
    let newName = oldName;
    const row = new Setting(this.contentEl).setName("New name");
    const errorEl = row.descEl;
    const submit = async (): Promise<void> => {
      if (this.isSubmitting) return;
      const name = newName.trim();
      if (!isValidWorkspaceName(name)) {
        errorEl.setText("Choose a valid workspace name.");
        return;
      }
      if (name !== oldName && plugin.hasWorkspace(name)) {
        errorEl.setText("Another workspace already has this name.");
        return;
      }
      this.isSubmitting = true;
      try {
        if (name !== oldName) await plugin.rename(oldName, name);
        this.close();
        onDone();
      } finally {
        this.isSubmitting = false;
      }
    };
    row.addText((text) => {
      text.setValue(oldName).onChange((value) => (newName = value));
      this.inputEl = text.inputEl;
    });
    this.scope.register([], "Enter", (evt) => {
      if (!evt.isComposing) void submit();
      return false;
    });
    new Setting(this.contentEl).addButton((button) => button.setButtonText("Rename").setCta().onClick(() => void submit()));
  }

  onOpen(): void {
    this.inputEl?.focus();
    this.inputEl?.select();
  }
}

class DeleteModal extends Modal {
  private isSubmitting = false;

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
            if (this.isSubmitting) return;
            this.isSubmitting = true;
            try {
              await plugin.remove(name);
              finish();
            } finally {
              this.isSubmitting = false;
            }
          }),
      );
  }
}
