// Loads the built main.js the way Obsidian does, with a stand-in for the app around it.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Extension } from "@codemirror/state";
import type { CodeIntelService, Note } from "../src/code-intel/service.ts";
import type { createCodeIntelExtension } from "../src/intel.ts";
import type { RunRecord, Settings } from "../src/main.ts";
import type { TerminalView } from "../src/terminal.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const requireInstalled = createRequire(import.meta.url);
// Loaded before there is a document, which CodeMirror would take for a browser.
requireInstalled("@codemirror/view");
const { EditorState, StateField } = requireInstalled("@codemirror/state") as typeof import("@codemirror/state");
export { EditorState };

type EventHandler = (...values: unknown[]) => unknown;

export const shownNotices: string[] = [];

class Notice {
  constructor(message: string) {
    shownNotices.push(message);
  }
}

export const openedDialogs: { onAccept(): void }[] = [];

class Modal {
  onAccept() {}
  open() {
    openedDialogs.push(this);
  }
}

class FileSystemAdapter {
  basePath = tmpdir();
  getBasePath = () => this.basePath;
}

class PluginBase {
  // The text of every note.
  noteText = "";
  handlers = new Map<string, EventHandler>();
  extensions: Extension[] = [];
  settingTab: { hide(): void } | undefined;
  createTerminal: ((leaf: object) => TerminalView) | undefined;
  localStorage = new Map<string, unknown>();
  app = {
    loadLocalStorage: (key: string): unknown => this.localStorage.get(key) ?? null,
    saveLocalStorage: (key: string, value: unknown): void => {
      if (value === null || value === undefined) this.localStorage.delete(key);
      else this.localStorage.set(key, value);
    },
    workspace: { layoutReady: true, on: (name: string, handler: EventHandler) => this.handlers.set(name, handler), onLayoutReady: (run: () => void) => run(), iterateAllLeaves() {}, getActiveViewOfType: () => null },
    vault: { on: (name: string, handler: EventHandler) => this.handlers.set(name, handler), adapter: new FileSystemAdapter(), getFileByPath: (path: string) => ({ path }), cachedRead: async () => this.noteText },
    metadataCache: { on: (name: string, handler: EventHandler) => this.handlers.set(name, handler), getFileCache: (_: unknown): unknown => null },
  };
  loadData = async (): Promise<object | null> => null;
  saveData = async () => undefined;
  addSettingTab(tab: { hide(): void }) {
    this.settingTab = tab;
  }
  addCommand() {}
  registerView(_: string, createView: (leaf: object) => TerminalView) {
    this.createTerminal = createView;
  }
  registerMarkdownPostProcessor() {}
  registerEvent() {}
  registerDomEvent(_: unknown, name: string, handler: EventHandler) {
    this.handlers.set(name, handler);
  }
  registerInterval(id: number) {
    clearInterval(id);
  }
  register() {}
  registerEditorExtension(extension: Extension) {
    this.extensions.push(extension);
  }
}

export type BuiltPlugin = PluginBase & {
  settings: Settings;
  codeIntel: ReturnType<typeof createCodeIntelExtension>;
  codeIntelService: CodeIntelService | undefined;
  isRunApproved(): boolean;
  hasApprovedServerPaths(): boolean;
  approveRunOnThisDevice(): void;
  approveCurrentConfigOnThisDevice(): void;
  revokeRunPermission(): void;
  createNote(file: unknown, text: string): Promise<Note>;
  resolvePython(file: unknown, vaultPath: string): string;
  showProblem(message: string): void;
  startRun(notePath: string, code: string, line: number): Promise<RunRecord | null>;
  saveOutput(file: unknown, record: RunRecord): Promise<boolean>;
  onload(): Promise<void>;
  onunload(): void;
};

// requireFromNode answers for every module that is neither Obsidian nor its editor.
export function createBuiltPlugin(isMac: boolean, requireFromNode: (name: string) => unknown): BuiltPlugin {
  // In a folder of its own, because test files run side by side.
  const folder = mkdtempSync(path.join(tmpdir(), "code-intel-"));
  let code: string;
  try {
    execFileSync(process.execPath, ["esbuild.config.mjs", `${folder}/main.js`], { cwd: root });
    code = readFileSync(`${folder}/main.js`, "utf8");
  } finally {
    rmSync(folder, { recursive: true });
  }
  const known: Record<string, unknown> = {
    Platform: { isDesktopApp: isMac, isMacOS: isMac, isLinux: false, isWin: false, isMobile: !isMac },
    Plugin: PluginBase,
    FileSystemAdapter,
    Notice,
    Modal,
    setIcon() {},
    editorInfoField: StateField.define({ create: () => null, update: (value) => value }),
  };
  const obsidian = new Proxy(known, { get: (target, name: string) => target[name] ?? class {} });
  const classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
  Object.assign(globalThis, { window: globalThis, self: globalThis, document: { body: { classList }, documentElement: { style: {} } } });
  const module: { exports: { default?: new () => BuiltPlugin } } = { exports: {} };
  const requireModule = (name: string): unknown => (name === "obsidian" ? obsidian : /^@(?:codemirror|lezer)\//.test(name) ? requireInstalled(name) : requireFromNode(name));
  new Function("module", "exports", "require", code)(module, module.exports, requireModule);
  return new module.exports.default!();
}
