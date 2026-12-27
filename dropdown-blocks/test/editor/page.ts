import { Compartment, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import DropdownBlocksPlugin from "../../src/main";
import { createObsidianLivePreview } from "../../../test-harness/live-preview.ts";
import { createEditorAdapter, createMenuStub, setLivePreviewEffect, type Plugin as StubPlugin } from "../../../test-harness/obsidian.ts";

interface EditorRecord {
  view: EditorView;
  plugin: StubPlugin;
  editor: ReturnType<typeof createEditorAdapter>;
}

declare global {
  interface Window {
    createDropdownEditor(parent: Element, id: string, doc: string): void;
    setLivePreview(id: string, enabled: boolean): void;
    getContextMenuTitles(id: string): string[];
    clickContextMenuItem(id: string, title: string): boolean;
    runCommand(id: string, commandId: string): boolean;
    dispatchScrollIntoView(id: string, pos: number): void;
    editors: Map<string, EditorView>;
  }
}

const records = new Map<string, EditorRecord>();
window.editors = new Map();

window.createDropdownEditor = (parent, id, doc) => {
  const plugin = new (DropdownBlocksPlugin as unknown as new () => StubPlugin & { onload(): void })();
  plugin.onload();
  // Mirror Obsidian's real EditorView lifecycle: construct EditorView first so CM6 attaches InputState listeners before Compartment.reconfigure mounts plugin extensions.
  const dynamicExtensions = new Compartment();
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      extensions: dynamicExtensions.of([]),
    }),
  });
  view.dispatch({
    effects: dynamicExtensions.reconfigure([
      createObsidianLivePreview(true),
      EditorView.lineWrapping,
      ...plugin.editorExtensions,
    ]),
  });
  const editor = createEditorAdapter(view);
  records.set(id, { view, plugin, editor });
  window.editors.set(id, view);
};

window.setLivePreview = (id, enabled) => {
  const record = records.get(id);
  if (!record) return;
  record.view.dispatch({ effects: setLivePreviewEffect.of(enabled) });
};

window.getContextMenuTitles = (id) => {
  const record = records.get(id);
  if (!record) return [];
  const menu = createMenuStub();
  record.plugin.app.workspace.trigger("editor-menu", menu, record.editor, {});
  return menu.items.map((item) => item.title);
};

window.clickContextMenuItem = (id, title) => {
  const record = records.get(id);
  if (!record) return false;
  const menu = createMenuStub();
  record.plugin.app.workspace.trigger("editor-menu", menu, record.editor, {});
  const found = menu.items.find((item) => item.title === title);
  if (!found) return false;
  found.click();
  return true;
};

window.runCommand = (id, commandId) => {
  const record = records.get(id);
  if (!record) return false;
  const cmd = record.plugin.commands.find((entry) => entry.id === commandId);
  if (!cmd) return false;
  if (cmd.editorCallback) {
    cmd.editorCallback(record.editor);
    return true;
  }
  if (cmd.editorCheckCallback) {
    if (!cmd.editorCheckCallback(true, record.editor)) return false;
    return cmd.editorCheckCallback(false, record.editor);
  }
  return false;
};

window.dispatchScrollIntoView = (id, pos) => {
  const record = records.get(id);
  if (!record) return;
  record.view.dispatch({ effects: EditorView.scrollIntoView(pos) });
};
