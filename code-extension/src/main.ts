import { syntaxTree } from "@codemirror/language";
import { Prec, type Text } from "@codemirror/state";
import { keymap, type EditorView } from "@codemirror/view";
import { base64ToArrayBuffer, FileSystemAdapter, MarkdownView, Modal, Notice, Platform, Plugin, PluginSettingTab, Setting, type App, type Editor, type TFile } from "obsidian";
import { createBlockExtensions, decorateRenderedBlocks, indentCodeLines, refreshBlocksEffect, toggleCodeComment } from "./blocks";
import { findCodeBlocks } from "./code-intel/fences";
import { findProgram } from "./code-intel/locate";
import type { CodeIntelService, Note } from "./code-intel/service";
import { buildOutputEdit, findBlock, findBlocks, OUTPUT_LANGUAGE } from "./fence";
import { disposeHighlighter, editorHighlighter, findRunGrammar, highlightRenderedCode } from "./highlight";
import { createCodeIntelExtension, startCodeIntelService } from "./intel";
import { createOutputPanel, type OutputPanel } from "./output";
import { TERMINAL_VIEW_TYPE, TerminalView } from "./terminal";
import { DEFAULT_COMMANDS, endSession, endSessionsWhere, getDefaultCommands, hasSession, loadShellPath, resetRunnerState, runBlock, runInSession, stopAllProcesses, type RunEvent, type RunHandle } from "./runner";

type ColorTheme = "auto" | "light" | "dark";

export interface Settings {
  colorTheme: ColorTheme;
  keepIndent: boolean;
  indentAfterColon: boolean;
  indentAfterBracket: boolean;
  indentSize: number;
  useTabs: boolean;
  showHeader: boolean;
  showLineNumbers: boolean;
  indentWithTabKey: boolean;
  commentWithShortcut: boolean;
  enableRun: boolean;
  saveOutput: boolean;
  timeoutSeconds: number;
  usePythonSessions: boolean;
  pythonPath: string;
  commands: Record<string, string>;
  enableCodeIntel: boolean;
  joinPythonBlocks: boolean;
  serverIdleMinutes: number;
  clangdPath: string;
  basedpyrightPath: string;
  tsserverPath: string;
}

interface LocalTrustState {
  hasAgreedToRun: boolean;
  approvedConfigHash: string;
}

const LOCAL_TRUST_KEY = "code-extension:trust";
const EMPTY_TRUST: LocalTrustState = { hasAgreedToRun: false, approvedConfigHash: "" };
const BASE64_PATTERN = /^[A-Za-z0-9+/\s]+=*$/;

function buildDefaultSettings(): Settings {
  return {
    colorTheme: "auto",
    keepIndent: true,
    indentAfterColon: true,
    indentAfterBracket: true,
    indentSize: 4,
    useTabs: false,
    showHeader: true,
    showLineNumbers: false,
    indentWithTabKey: true,
    commentWithShortcut: true,
    enableRun: true,
    saveOutput: true,
    timeoutSeconds: 120,
    usePythonSessions: true,
    pythonPath: "",
    commands: getDefaultCommands(),
    enableCodeIntel: true,
    joinPythonBlocks: true,
    serverIdleMinutes: 5,
    clangdPath: "",
    basedpyrightPath: "",
    tsserverPath: "",
  };
}

function clampInteger(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function readBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function readString(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function sanitizeSettings(raw: unknown): Settings {
  const defaults = buildDefaultSettings();
  if (typeof raw !== "object" || raw === null) return defaults;
  const saved = raw as Record<string, unknown>;
  const colorTheme: ColorTheme = saved.colorTheme === "light" || saved.colorTheme === "dark" ? saved.colorTheme : "auto";
  const commands: Record<string, string> = { ...defaults.commands };
  if (typeof saved.commands === "object" && saved.commands !== null) {
    for (const [key, value] of Object.entries(saved.commands as Record<string, unknown>)) {
      if (typeof value === "string") commands[key] = value;
    }
  }
  return {
    colorTheme,
    keepIndent: readBoolean(saved.keepIndent, defaults.keepIndent),
    indentAfterColon: readBoolean(saved.indentAfterColon, defaults.indentAfterColon),
    indentAfterBracket: readBoolean(saved.indentAfterBracket, defaults.indentAfterBracket),
    indentSize: clampInteger(saved.indentSize, 1, 16, defaults.indentSize),
    useTabs: readBoolean(saved.useTabs, defaults.useTabs),
    showHeader: readBoolean(saved.showHeader, defaults.showHeader),
    showLineNumbers: readBoolean(saved.showLineNumbers, defaults.showLineNumbers),
    indentWithTabKey: readBoolean(saved.indentWithTabKey, defaults.indentWithTabKey),
    commentWithShortcut: readBoolean(saved.commentWithShortcut, defaults.commentWithShortcut),
    enableRun: readBoolean(saved.enableRun, defaults.enableRun),
    saveOutput: readBoolean(saved.saveOutput, defaults.saveOutput),
    timeoutSeconds: clampInteger(saved.timeoutSeconds, 1, 3600, defaults.timeoutSeconds),
    usePythonSessions: readBoolean(saved.usePythonSessions, defaults.usePythonSessions),
    pythonPath: readString(saved.pythonPath, defaults.pythonPath).trim(),
    commands,
    enableCodeIntel: readBoolean(saved.enableCodeIntel, defaults.enableCodeIntel),
    joinPythonBlocks: readBoolean(saved.joinPythonBlocks, defaults.joinPythonBlocks),
    serverIdleMinutes: clampInteger(saved.serverIdleMinutes, 1, 240, defaults.serverIdleMinutes),
    clangdPath: readString(saved.clangdPath, defaults.clangdPath).trim(),
    basedpyrightPath: readString(saved.basedpyrightPath, defaults.basedpyrightPath).trim(),
    tsserverPath: readString(saved.tsserverPath, defaults.tsserverPath).trim(),
  };
}

function fingerprintExecutableSettings(settings: Settings): string {
  const sortedCommands = Object.keys(settings.commands)
    .sort()
    .map((key) => [key, settings.commands[key]]);
  return JSON.stringify({
    pythonPath: settings.pythonPath,
    clangdPath: settings.clangdPath,
    basedpyrightPath: settings.basedpyrightPath,
    tsserverPath: settings.tsserverPath,
    commands: sortedCommands,
  });
}

function hasCustomServerPaths(settings: Settings): boolean {
  return settings.pythonPath !== "" || settings.clangdPath !== "" || settings.basedpyrightPath !== "" || settings.tsserverPath !== "";
}

// A block that is running, or that finished and keeps its panel because its output is not saved in the note.
export interface RunRecord {
  panel: OutputPanel;
  isRunning: boolean;
  notePath: string;
  // Line of the block's opening fence, counted from 0 (-1 while the block is deleted), and the block's code. Open editors rewrite both as the note
  // is edited, so the run stays with its block when the code changes and when another block holds the same code.
  line: number;
  code: string;
  // The editor text that line was last set for. A second editor on the note reaches the same text a moment later and takes the line from here.
  lineText?: Text;
}

// Only the on/off settings, so addToggle cannot be handed "indentSize".
type ToggleKey = { [K in keyof Settings]: Settings[K] extends boolean ? K : never }[keyof Settings];

class CodeExtensionSettingTab extends PluginSettingTab {
  saveTimer: number | undefined;
  hasPendingTextSave = false;
  hasPendingConfigApproval = false;

  constructor(app: App, private plugin: CodeExtension) {
    super(app, plugin);
  }

  scheduleTextSave(approveConfig = false): void {
    this.hasPendingTextSave = true;
    if (approveConfig) this.hasPendingConfigApproval = true;
    window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = undefined;
      const shouldApprove = this.hasPendingConfigApproval;
      this.hasPendingTextSave = false;
      this.hasPendingConfigApproval = false;
      if (shouldApprove) this.plugin.approveCurrentConfigOnThisDevice();
      void this.plugin.saveSettings();
    }, 300);
  }

  addToggle(key: ToggleKey, name: string, desc: string): void {
    new Setting(this.containerEl).setName(name).setDesc(desc).addToggle((toggle) =>
      toggle.setValue(this.plugin.settings[key]).onChange(async (value) => {
        this.plugin.settings[key] = value;
        await this.plugin.saveSettings();
      }));
  }

  addPath(key: "pythonPath" | "clangdPath" | "basedpyrightPath" | "tsserverPath", name: string, desc: string, placeholder: string): void {
    new Setting(this.containerEl).setName(name).setDesc(desc).addText((text) =>
      text.setPlaceholder(placeholder).setValue(this.plugin.settings[key]).onChange((value) => {
        this.plugin.settings[key] = value.trim();
        this.scheduleTextSave(true);
      }));
  }

  addNumber(key: "indentSize" | "timeoutSeconds" | "serverIdleMinutes", name: string, desc: string, max: number): void {
    new Setting(this.containerEl).setName(name).setDesc(desc).addText((text) =>
      text.setValue(String(this.plugin.settings[key])).onChange((value) => {
        const number = Number(value);
        if (!Number.isInteger(number) || number < 1 || number > max) return;
        this.plugin.settings[key] = number;
        this.scheduleTextSave(false);
      }));
  }

  display(): void {
    const { settings } = this.plugin;
    const isMac = Platform.isMacOS;
    const commentShortcut = isMac ? "Cmd+/" : "Ctrl+/";
    this.containerEl.empty();
    new Setting(this.containerEl).setName("Code blocks").setHeading();
    new Setting(this.containerEl)
      .setName("Color theme")
      .setDesc("Follow Obsidian switches between Winter is Coming (light) and One Dark Pro (dark) with your Obsidian theme.")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("auto", "Follow Obsidian")
          .addOption("light", "Light (Winter is Coming)")
          .addOption("dark", "Dark (One Dark Pro)")
          .setValue(settings.colorTheme)
          .onChange(async (value) => {
            settings.colorTheme = value === "light" || value === "dark" ? value : "auto";
            await this.plugin.saveSettings();
          }));
    this.addToggle("showHeader", "Show the file name in reading view", "A block whose fence line has title=\"two_sum.py\" shows that name above the code.");
    this.addToggle("showLineNumbers", "Show line numbers", "Numbers the lines of each code block in reading view and in the editor.");

    new Setting(this.containerEl).setName("Typing in code blocks").setHeading();
    this.addToggle("keepIndent", "Keep indentation on Enter", "A new line starts at the same indentation as the line above.");
    this.addToggle("indentAfterColon", "Indent after a colon", "Enter after a line that ends in : starts the next line one level deeper, as in Python.");
    this.addToggle("indentAfterBracket", "Indent after an opening bracket",
      "Enter after {, [ or ( starts the next line one level deeper. A closing bracket right after the cursor moves to its own line.");
    this.addNumber("indentSize", "Indent size", "Spaces per indent level, from 1 to 16.", 16);
    this.addToggle("useTabs", "Indent with tabs", "Insert one tab per indent level instead of spaces.");
    this.addToggle("indentWithTabKey", "Indent with Tab and Shift+Tab", "Inside a code block, Tab indents the selected lines and Shift+Tab removes one level.");
    this.addToggle("commentWithShortcut", "Comment code with the comment shortcut",
      `Inside a code block, Obsidian's Toggle comment command (${commentShortcut}) adds or removes the language's comment marker instead of %%.`);

    if (!this.plugin.canRunCode()) return;
    new Setting(this.containerEl).setName("Running code").setHeading();
    this.addToggle("enableRun", "Show the Run button", "Code you run has your full permissions: it can read and delete your files and use the network. No code from a note runs until you click Run.");
    this.addToggle("saveOutput", "Save output in the note", "Writes what a block prints into an output block below it. Add nosave to a fence line to keep one block's output out of the note.");
    this.addNumber("timeoutSeconds", "Time limit", "Seconds before a run that is not a Python session is stopped, from 1 to 3600.", 3600);
    this.addToggle("usePythonSessions", "Keep a Python session per note", "Python blocks in one note share variables, as cells in a notebook do. The session ends after 30 idle minutes or when the note closes.");
    const defaultPythonPlaceholder = Platform.isWin ? "python" : "python3";
    this.addPath("pythonPath", "Python interpreter", `Path to python, used when the note has no python property and no .venv folder at or above it. Empty means ${defaultPythonPlaceholder} from your PATH.`, defaultPythonPlaceholder);
    for (const grammar of Object.keys(DEFAULT_COMMANDS)) {
      new Setting(this.containerEl).setName(`Command for ${grammar}`).setDesc("{file} is the temporary file that holds the block. Empty removes the Run button." + (grammar === "shellscript" ? " Blocks marked bash, sh, shell and zsh all run with this command." : ""))
        .addText((text) => text.setValue(settings.commands[grammar] ?? "").onChange((value) => {
          settings.commands = { ...settings.commands, [grammar]: value };
          this.scheduleTextSave(true);
        }));
    }
    new Setting(this.containerEl)
      .setName("Reset commands to defaults")
      .setDesc("Restore the built-in run commands for this operating system.")
      .addButton((button) => button.setButtonText("Reset").onClick(async () => {
        settings.commands = getDefaultCommands();
        this.plugin.approveCurrentConfigOnThisDevice();
        await this.plugin.saveSettings();
        this.display();
      }));
    if (this.plugin.isRunApproved()) {
      new Setting(this.containerEl)
        .setName("Run permission on this device")
        .setDesc("Run approval is stored only on this machine and never synced through data.json.")
        .addButton((button) => button.setButtonText("Revoke run permission").onClick(() => {
          this.plugin.revokeRunPermission();
          this.display();
        }));
    }

    new Setting(this.containerEl).setName("Checking code").setHeading();
    this.addToggle("enableCodeIntel", "Check code and explain names",
      "While you edit a note, underlines errors, warnings and unknown names in its CUDA, C++, C, Python, TypeScript and JavaScript blocks, and shows signatures and docs on hover. Once you approve running code on this device, vault .venv interpreters and server config files (such as .clangd) are also used.");
    this.addToggle("joinPythonBlocks", "Read the Python blocks of a note as one file", "A name from one block is known in the blocks below it. Turn this off to check each block by itself.");
    this.addNumber("serverIdleMinutes", "Stop language servers after", "Minutes without use, from 1 to 240. The next check starts them again.", 240);
    const searched = "Empty means that it is searched for.";
    const clangdHint = isMac ? "brew install llvm" : Platform.isWin ? "winget install LLVM.LLVM" : "your package manager (e.g. apt install clangd)";
    this.addPath("clangdPath", "clangd", `Path to the language server for CUDA, C++ and C. Install via ${clangdHint}. ${searched}`, "clangd");
    this.addPath("basedpyrightPath", "basedpyright-langserver", `Path to the language server for Python. Install via uv tool install basedpyright or pip install basedpyright. ${searched}`, "basedpyright-langserver");
    this.addPath("tsserverPath", "tsserver.js", `Path to the language server for TypeScript and JavaScript (comes with VS Code or npm install -g typescript). Needs Node.js. ${searched}`, "tsserver.js");
  }

  // The servers start again only once all changes are made, and not for each letter of a path.
  hide(): void {
    if (this.saveTimer !== undefined) {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
    if (this.hasPendingTextSave) {
      const shouldApprove = this.hasPendingConfigApproval;
      this.hasPendingTextSave = false;
      this.hasPendingConfigApproval = false;
      if (shouldApprove) this.plugin.approveCurrentConfigOnThisDevice();
      void this.plugin.saveSettings();
    }
    this.plugin.startCodeIntel();
  }
}

class RunWarningModal extends Modal {
  constructor(app: App, private isConfigChanged: boolean, private onAccept: () => void) {
    super(app);
  }

  onOpen(): void {
    this.setTitle(this.isConfigChanged ? "Review updated run settings?" : "Run code from your notes?");
    if (this.isConfigChanged) {
      this.contentEl.createEl("p", {
        text: "The saved run commands or tool paths in data.json changed since you last approved them on this device (for example through vault sync). Review them in Settings before running.",
      });
    }
    this.contentEl.createEl("p", {
      text: "Code you run has your full permissions. It can read, change and delete any file you can, and it can use the network. Nothing limits it. Read a block before you run it, above all when you pasted it from somewhere else.",
    });
    this.contentEl.createEl("p", {
      text: "A Python block runs with the interpreter named in the note's python property, or the one in a .venv folder at or above the note, when either exists. Once you agree on this device, the plugin also uses that interpreter and nearby server settings files (such as .clangd) when checking code in open notes.",
    });
    new Setting(this.contentEl)
      .addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((button) => button.setButtonText("Run code").setCta().onClick(() => {
        this.close();
        this.onAccept();
      }));
  }
}

function expandHome(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return (require("os") as typeof import("os")).homedir();
  return trimmed.replace(/^~(?=[\\/])/, (require("os") as typeof import("os")).homedir());
}

function resolveCanonicalPath(filePath: string): string {
  const fs = require("fs") as typeof import("fs");
  const path = require("path") as typeof import("path");
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

export default class CodeExtension extends Plugin {
  settings: Settings = buildDefaultSettings();
  localTrust: LocalTrustState = { ...EMPTY_TRUST };
  isLoaded = false;
  runs = new Set<RunRecord>();
  codeIntel = createCodeIntelExtension({
    getService: () => this.codeIntelService,
    createNote: (file, text) => this.createNote(file, text),
  });
  codeIntelService: CodeIntelService | undefined;
  stoppingServices = new Set<CodeIntelService>();
  // The settings that the running service was started with.
  codeIntelSettings: string | undefined;
  shownProblems = new Set<string>();
  // Puts Obsidian's own comment command back when the plugin unloads.
  restoreToggleComment: (() => void) | undefined;

  loadLocalTrust(): LocalTrustState {
    try {
      const storageApp = this.app as App & { loadLocalStorage?: (key: string) => unknown };
      const raw = storageApp.loadLocalStorage?.(LOCAL_TRUST_KEY);
      const parsed = typeof raw === "string" ? (JSON.parse(raw) as unknown) : raw;
      if (typeof parsed === "object" && parsed !== null) {
        const record = parsed as Record<string, unknown>;
        return {
          hasAgreedToRun: record.hasAgreedToRun === true,
          approvedConfigHash: typeof record.approvedConfigHash === "string" ? record.approvedConfigHash : "",
        };
      }
    } catch {
      // Ignore malformed local storage and require re-approval.
    }
    return { ...EMPTY_TRUST };
  }

  saveLocalTrust(): void {
    try {
      const storageApp = this.app as App & { saveLocalStorage?: (key: string, data: unknown) => void };
      storageApp.saveLocalStorage?.(LOCAL_TRUST_KEY, JSON.stringify(this.localTrust));
    } catch {
      // Fall back to in-memory trust for the current session.
    }
  }

  isRunApproved(): boolean {
    return this.localTrust.hasAgreedToRun && this.localTrust.approvedConfigHash === fingerprintExecutableSettings(this.settings);
  }

  hasApprovedServerPaths(): boolean {
    return !hasCustomServerPaths(this.settings) || this.localTrust.approvedConfigHash === fingerprintExecutableSettings(this.settings);
  }

  approveRunOnThisDevice(): void {
    this.localTrust = {
      hasAgreedToRun: true,
      approvedConfigHash: fingerprintExecutableSettings(this.settings),
    };
    this.saveLocalTrust();
  }

  approveCurrentConfigOnThisDevice(): void {
    this.localTrust = {
      ...this.localTrust,
      approvedConfigHash: fingerprintExecutableSettings(this.settings),
    };
    this.saveLocalTrust();
  }

  revokeRunPermission(): void {
    this.localTrust = { ...EMPTY_TRUST };
    this.saveLocalTrust();
    this.startCodeIntel();
    this.refreshOpenNotes();
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.applyColorTheme();
    this.refreshOpenNotes();
  }

  // Starts, restarts or stops the checks to match the settings. The language servers themselves start with the first block that needs them.
  startCodeIntel(): void {
    if (!this.canCheckCode()) return;
    const { enableCodeIntel, joinPythonBlocks, serverIdleMinutes, clangdPath, basedpyrightPath, tsserverPath, pythonPath, enableRun } = this.settings;
    const isServerPathsTrusted = this.hasApprovedServerPaths();
    const effectivePaths = isServerPathsTrusted
      ? { clangd: clangdPath, basedpyright: basedpyrightPath, tsserver: tsserverPath }
      : { clangd: "", basedpyright: "", tsserver: "" };
    const settingsKey = JSON.stringify([enableCodeIntel, joinPythonBlocks, serverIdleMinutes, effectivePaths, isServerPathsTrusted ? pythonPath : "", enableRun, this.isRunApproved()]);
    if (settingsKey === this.codeIntelSettings) return;
    this.codeIntelSettings = settingsKey;
    this.shownProblems.clear();
    const previous = this.codeIntelService;
    if (previous) {
      this.stoppingServices.add(previous);
      void previous.stop().finally(() => this.stoppingServices.delete(previous));
    }
    if (enableCodeIntel && !isServerPathsTrusted) {
      this.showProblem("Custom tool paths from data.json were not approved on this device yet. Default tool discovery is used until you approve them.");
    }
    this.codeIntelService = enableCodeIntel
      ? startCodeIntelService(this, (notePath) => this.codeIntel.showFindings(notePath), effectivePaths)
      : undefined;
    this.codeIntel.refresh();
  }

  isDarkCodeTheme(): boolean {
    if (this.settings.colorTheme === "dark") return true;
    if (this.settings.colorTheme === "light") return false;
    return document.body.classList.contains("theme-dark");
  }

  applyColorTheme(): void {
    const bodies = new Set<HTMLElement>([document.body]);
    this.app.workspace.iterateAllLeaves((leaf) => {
      bodies.add(leaf.view.containerEl.ownerDocument.body);
    });
    for (const body of bodies) {
      body.classList.toggle("code-extension-theme-light", this.settings.colorTheme === "light");
      body.classList.toggle("code-extension-theme-dark", this.settings.colorTheme === "dark");
    }
    const isDark = this.isDarkCodeTheme();
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (leaf.view instanceof TerminalView) leaf.view.applyTheme(isDark);
    });
  }

  // Redraws reading views and editor decorations so they pick up a changed setting or a changed run.
  refreshOpenNotes(): void {
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (leaf.view instanceof MarkdownView) leaf.view.previewMode.rerender(true);
    });
    this.refreshEditors();
  }

  refreshEditors(): void {
    this.app.workspace.iterateAllLeaves((leaf) => {
      // Obsidian does not declare `cm`, the CodeMirror view behind its editor.
      if (leaf.view instanceof MarkdownView) (leaf.view.editor as Editor & { cm?: EditorView }).cm?.dispatch({ effects: refreshBlocksEffect.of(null) });
    });
  }

  canRunCode(): boolean {
    return Platform.isDesktopApp;
  }

  canCheckCode(): boolean {
    return Platform.isDesktopApp;
  }

  // The integrated terminal relies on Python's POSIX pty module.
  canOpenTerminal(): boolean {
    return Platform.isDesktopApp && (Platform.isMacOS || Platform.isLinux);
  }

  canRunBlocks(): boolean {
    return this.settings.enableRun && this.canRunCode();
  }

  findRun(notePath: string, line: number): RunRecord | undefined {
    return [...this.runs].find((record) => record.notePath === notePath && record.line === line);
  }

  // The note's view when it is open for editing.
  findOpenView(file: TFile): MarkdownView | null {
    // In reading view the editor behind the note is hidden and out of date, and Obsidian does not save what is written to it.
    const isEditing = (view: unknown): view is MarkdownView => view instanceof MarkdownView && view.file === file && view.getMode() === "source";
    // With the note in two panes, Obsidian copies each pane's whole text over the other, so a write goes to the pane being typed in.
    const active = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (isEditing(active)) return active;
    let found: MarkdownView | null = null;
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (isEditing(leaf.view)) found = leaf.view;
    });
    return found;
  }

  getVaultBasePath(): string {
    const { adapter } = this.app.vault;
    return adapter instanceof FileSystemAdapter ? adapter.getBasePath() : "";
  }

  // The interpreter from the settings (when trusted on this device), or else the shell's default python.
  getDefaultPython(): string {
    const fallback = process.platform === "win32" ? "python" : "python3";
    if (!this.hasApprovedServerPaths()) return fallback;
    return expandHome(this.settings.pythonPath) || fallback;
  }

  // The python property of the note, then a .venv at or above the note, then the default. A relative path starts at the folder of the note.
  resolvePython(file: TFile, vaultPath: string): string {
    const path = require("path") as typeof import("path");
    const fs = require("fs") as typeof import("fs");
    const noteDir = path.dirname(path.join(vaultPath, file.path));
    const fromNote: unknown = this.app.metadataCache.getFileCache(file)?.frontmatter?.python;
    let python = "";
    if (typeof fromNote === "string" && fromNote.trim() !== "") {
      const trimmed = fromNote.trim();
      const hasUnsafeChars = /[\0\r\n"'&|;`$<>!]/.test(trimmed);
      if (!hasUnsafeChars) {
        const expanded = expandHome(trimmed);
        const isRelativePath = !trimmed.startsWith("~") && !path.isAbsolute(expanded) && (expanded.includes("/") || expanded.includes("\\"));
        if (isRelativePath) {
          const resolved = path.resolve(noteDir, expanded);
          const rel = path.relative(resolveCanonicalPath(vaultPath), resolveCanonicalPath(resolved));
          if (!rel.startsWith("..") && !path.isAbsolute(rel)) python = resolved;
        } else {
          python = expanded;
        }
      }
    }
    const venvRel = process.platform === "win32" ? path.join(".venv", "Scripts", "python.exe") : path.join(".venv", "bin", "python");
    for (let folder = file.parent; folder && python === ""; folder = folder.parent) {
      const candidate = path.join(vaultPath, folder.path, venvRel);
      if (fs.existsSync(candidate)) python = candidate;
    }
    python ||= this.getDefaultPython();
    return python.includes("/") || python.includes("\\") ? path.resolve(noteDir, python) : python;
  }

  // Puts together what the checks need to know about a note.
  async createNote(file: TFile, text: string): Promise<Note> {
    const path = require("path") as typeof import("path");
    const vaultPath = this.getVaultBasePath();
    // No file of the vault counts, such as a .clangd or a .venv, until running code from notes was allowed on this device.
    const isRunAllowed = this.isRunApproved() && this.canRunBlocks();
    const note: Note = { id: file.path, text, folder: isRunAllowed ? path.dirname(path.join(vaultPath, file.path)) : undefined };
    if (!findCodeBlocks(text).some(({ language }) => language === "python")) return note;
    const env = { ...process.env, PATH: await loadShellPath() };
    const python = isRunAllowed ? this.resolvePython(file, vaultPath) : this.getDefaultPython();
    const pythonPath = findProgram(python, { env, platform: process.platform, statSync: (require("fs") as typeof import("fs")).statSync });
    if (pythonPath !== undefined) return { ...note, pythonPath };
    this.showProblem(`The Python interpreter ${python} was not found, so the packages that a note imports may count as unknown.`);
    return note;
  }

  // Tells once about a problem with the checks, because code that is not checked looks as if it had no mistakes.
  showProblem(message: string): void {
    // What a server wrote may have its process id or the time in brackets, which differ each time.
    const problem = message.replace(/\[[\d:.]+\]/g, "");
    if (this.shownProblems.has(problem)) return;
    this.shownProblems.add(problem);
    new Notice(`Code Extension: ${message}`, 10_000);
  }

  async startRun(notePath: string, code: string, hintLine: number): Promise<RunRecord | null> {
    const file = this.app.vault.getFileByPath(notePath);
    const adapter = this.app.vault.adapter;
    if (!file || !(adapter instanceof FileSystemAdapter)) return null;
    const text = this.findOpenView(file)?.editor.getValue() ?? await this.app.vault.cachedRead(file);
    const block = findBlock(text.split(/\r?\n/), code, hintLine);
    const grammar = block ? findRunGrammar(block.fence.language) : undefined;
    const command = grammar ? this.settings.commands[grammar]?.trim() : undefined;
    if (!block || !grammar || !command) return null;
    if (!this.isRunApproved()) {
      const isConfigChanged = this.localTrust.hasAgreedToRun;
      new RunWarningModal(this.app, isConfigChanged, () => {
        this.approveRunOnThisDevice();
        this.startCodeIntel();
        void this.startRun(notePath, code, hintLine).then(() => this.refreshOpenNotes());
      }).open();
      return null;
    }
    const earlier = this.findRun(notePath, block.beginLine);
    if (earlier?.isRunning) return earlier;
    if (earlier) {
      this.runs.delete(earlier);
      earlier.panel.remove();
    }

    let handle: RunHandle | undefined;
    const panel = createOutputPanel(() => {
      if (record.isRunning) return handle?.stop();
      this.runs.delete(record);
      panel.remove();
      this.refreshEditors();
    });
    const record: RunRecord = { panel, isRunning: true, notePath, line: block.beginLine, code };
    this.runs.add(record);
    this.refreshEditors();

    const handleEvent = (event: RunEvent): void => {
      panel.addEvent(event);
      if (event.type !== "exit") return;
      record.isRunning = false;
      // A run that the plugin's unload killed ends here too, and its record is gone by then.
      if (!this.settings.saveOutput || block.fence.isNoSave || event.wasSkipped || !this.runs.has(record)) return;
      void this.saveOutput(file, record).then((isSaved) => {
        // The saved block now shows the output, so the panel would repeat it.
        if (!isSaved || !this.runs.has(record)) return;
        this.runs.delete(record);
        panel.remove();
        this.refreshEditors();
      });
    };
    const cwd = (require("path") as typeof import("path")).join(adapter.getBasePath(), file.parent?.path ?? "");
    const python = this.resolvePython(file, adapter.getBasePath());
    handle = grammar === "python" && this.settings.usePythonSessions
      ? runInSession(notePath, python, code, cwd, handleEvent)
      : runBlock(command, grammar, code, cwd, python, this.settings.timeoutSeconds, handleEvent);
    return record;
  }

  // Opens a shell in a pane below the current one, started in the folder of the note in front.
  async openTerminal(): Promise<void> {
    if (!this.canOpenTerminal()) return;
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) return;
    const folder = this.app.workspace.getActiveFile()?.parent?.path ?? "";
    const cwd = (require("path") as typeof import("path")).join(adapter.getBasePath(), folder);
    const leaf = this.app.workspace.getLeaf("split", "horizontal");
    await leaf.setViewState({ type: TERMINAL_VIEW_TYPE, active: true, state: { cwd } });
    await this.app.workspace.revealLeaf(leaf);
  }

  // Returns false when the block is no longer in the note, so the caller keeps the panel.
  async saveOutput(file: TFile, record: RunRecord): Promise<boolean> {
    const { panel } = record;
    const images: TFile[] = [];
    let oldImages: string[] | undefined;
    try {
      for (const [i, base64] of panel.images.entries()) {
        const cleaned = base64.trim();
        if (!cleaned || !BASE64_PATTERN.test(cleaned)) continue;
        const path = await this.app.fileManager.getAvailablePathForAttachment(`code-output-${Date.now()}-${i}.png`, file.path);
        images.push(await this.app.vault.createBinary(path, base64ToArrayBuffer(cleaned)));
      }
      let blockLine = -1;
      const buildChange = (text: string, isTracked: boolean) => {
        const eol = text.includes("\r\n") ? "\r\n" : "\n";
        const lines = text.split(/\r?\n/);
        // An open editor keeps record.line on the block. No editor follows a note that is closed or in reading view,
        // or one opened for editing after the run began, and there the block is searched for by its code.
        const tracked = isTracked ? findBlocks(lines).find((each) => each.beginLine === record.line && each.fence.language !== OUTPUT_LANGUAGE) : undefined;
        const block = tracked?.code === record.code ? tracked : (isTracked && record.line === -1 ? null : findBlock(lines, record.code, record.line));
        if (!block) return null;
        blockLine = block.beginLine;
        const edit = buildOutputEdit(lines, block, panel.readText(200), images.map((image) => image.name));
        oldImages = edit.oldImages;
        // The line-based edit becomes one replacement over the whole text.
        const getOffset = (line: number): number => lines.slice(0, line).reduce((sum, each) => sum + each.length + eol.length, 0);
        // Past the last line there is no newline to start from, so the insert brings its own.
        if (edit.fromLine >= lines.length) return { from: text.length, to: text.length, insert: edit.newLines.map((line) => eol + line).join("") };
        const from = getOffset(edit.fromLine);
        if (edit.toLine >= lines.length) return { from, to: text.length, insert: edit.newLines.join(eol) };
        return { from, to: getOffset(edit.toLine), insert: edit.newLines.map((line) => line + eol).join("") };
      };
      // An open note is changed through its editor, which keeps the cursor and the undo history intact.
      const editor = this.findOpenView(file)?.editor;
      if (editor) {
        const change = buildChange(editor.getValue(), true);
        if (change) editor.replaceRange(change.insert, editor.offsetToPos(change.from), editor.offsetToPos(change.to));
      } else {
        let shift = 0;
        await this.app.vault.process(file, (text) => {
          const change = buildChange(text, false);
          if (!change) return text;
          shift = change.insert.split(/\r?\n/).length - text.slice(change.from, change.to).split(/\r?\n/).length;
          return text.slice(0, change.from) + change.insert + text.slice(change.to);
        });
        // No editor saw this write, so the note's runs further down are moved here.
        for (const other of this.runs) {
          if (other.notePath !== file.path || other.line <= blockLine) continue;
          other.line += shift;
          // A hidden editor that still holds the old text would otherwise take the new line as its own.
          other.lineText = undefined;
        }
      }
      // With the block gone nothing links to the new image files.
      if (oldImages === undefined) {
        for (const image of images) await this.app.fileManager.trashFile(image);
      }
      for (const name of oldImages ?? []) {
        const old = this.app.metadataCache.getFirstLinkpathDest(name, file.path);
        if (old) await this.app.fileManager.trashFile(old);
      }
      return oldImages !== undefined;
    } catch (error) {
      for (const image of images) {
        await this.app.fileManager.trashFile(image).catch(() => undefined);
      }
      console.error("Code Extension: failed to save output:", error);
      return false;
    }
  }

  // Runs on Enter in the editor. Returning false hands the key back to Obsidian.
  insertCodeNewline(view: EditorView): boolean {
    const settings = this.settings;
    if (!settings.keepIndent && !settings.indentAfterColon && !settings.indentAfterBracket) return false;
    const { state } = view;
    const range = state.selection.main;
    if (state.readOnly || state.selection.ranges.length > 1 || !range.empty) return false;
    const line = state.doc.lineAt(range.head);
    // Obsidian names every syntax node on a code block line after its CSS classes, which include "codeblock".
    let isCodeLine = false;
    syntaxTree(state).iterate({
      from: line.from,
      to: line.to,
      enter: (node) => {
        if (node.type.name.includes("codeblock")) isCodeLine = true;
      },
    });
    if (!isCodeLine || /^[\s>]*(?:(?:[-*+]|\d+[.)])\s+)?(?:```|~~~)/.test(line.text)) return false;

    // In a callout or a list every code line repeats the fence's prefix, which the new line must repeat too.
    // A block still being typed has no closing fence and is not found, and then only its quote markers count as prefix.
    const block = findBlocks(state.doc.toString().split("\n")).find((each) => each.beginLine < line.number - 1 && line.number - 1 < each.endLine);
    const prefix = block
      ? line.text.slice(0, Math.min(/^[\s>]*/.exec(line.text)?.[0].length ?? 0, block.fence.prefix.length))
      : (/^(?:\s*>)+ ?/.exec(line.text)?.[0] ?? "");
    if (range.head - line.from < prefix.length) return false;
    const before = line.text.slice(prefix.length, range.head - line.from);
    const after = line.text.slice(range.head - line.from);
    const indent = prefix + (/^[ \t]*/.exec(before)?.[0] ?? "");
    const last = before.trimEnd().slice(-1);
    const closer = ({ "{": "}", "[": "]", "(": ")" } as Record<string, string>)[last];
    const isDeeper = (settings.indentAfterColon && last === ":") || (settings.indentAfterBracket && closer !== undefined);
    if (!isDeeper && (!settings.keepIndent || indent === prefix)) return false;

    const unit = settings.useTabs ? "\t" : " ".repeat(settings.indentSize);
    const head = "\n" + indent + (isDeeper ? unit : "");
    // With the cursor between a bracket pair, the closing bracket drops to its own line at the old indent.
    const isBetweenPair = settings.indentAfterBracket && closer !== undefined && after.trimStart().startsWith(closer);
    const skipped = after.length - after.trimStart().length;
    view.dispatch({
      changes: { from: range.head, to: range.head + skipped, insert: isBetweenPair ? head + "\n" + indent : head },
      selection: { anchor: range.head + head.length },
      scrollIntoView: true,
      userEvent: "input",
    });
    return true;
  }

  // Obsidian handles Cmd+/ before CodeMirror sees the key, so a keymap entry never runs. Its command calls
  // toggleComment on the editor, and wrapping that method is the one place a plugin can step in.
  wrapToggleComment(): void {
    if (this.restoreToggleComment || !this.isLoaded) return;
    const editor = this.app.workspace.getActiveViewOfType(MarkdownView)?.editor as (Editor & { cm?: EditorView; toggleComment?: () => void }) | undefined;
    let owner: object | null = editor ?? null;
    while (owner && !Object.prototype.hasOwnProperty.call(owner, "toggleComment")) owner = Object.getPrototypeOf(owner) as object | null;
    if (!editor || !owner) return;
    const holder = owner as { toggleComment: (this: Editor & { cm?: EditorView }, ...args: unknown[]) => unknown };
    const original = holder.toggleComment;
    const plugin = this;
    const runToggleComment: typeof original = function (...args) {
      if (plugin.isLoaded && plugin.settings.commentWithShortcut && this.cm && toggleCodeComment(this.cm)) return;
      return original.apply(this, args);
    };
    holder.toggleComment = runToggleComment;
    this.restoreToggleComment = () => {
      // Another plugin may have wrapped the method since, and putting the original back would remove its wrap.
      if (holder.toggleComment === runToggleComment) holder.toggleComment = original;
    };
  }

  async onload(): Promise<void> {
    this.isLoaded = true;
    if (this.canRunCode()) resetRunnerState();
    this.settings = sanitizeSettings(await this.loadData());
    this.localTrust = this.loadLocalTrust();
    this.applyColorTheme();
    this.registerEvent(this.app.workspace.on("css-change", () => this.applyColorTheme()));
    this.registerEvent(this.app.workspace.on("window-open", () => this.applyColorTheme()));
    this.addSettingTab(new CodeExtensionSettingTab(this.app, this));
    this.registerMarkdownPostProcessor(highlightRenderedCode);
    this.registerMarkdownPostProcessor((el, context) => decorateRenderedBlocks(this, el, context));
    this.registerEditorExtension([
      editorHighlighter,
      createBlockExtensions(this),
      this.canCheckCode() ? this.codeIntel.extension : [],
      Prec.high(keymap.of([
        { key: "Enter", run: (view) => this.insertCodeNewline(view) },
        { key: "Tab", run: (view) => indentCodeLines(this, view, false), shift: (view) => indentCodeLines(this, view, true) },
      ])),
    ]);
    this.startCodeIntel();
    // The editor class is only reachable through an open note, so the wrap waits for the first one.
    this.app.workspace.onLayoutReady(() => this.wrapToggleComment());
    this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.wrapToggleComment()));

    if (this.canRunCode()) {
      this.addCommand({
        id: "restart-python-session",
        name: "Restart the Python session of this note",
        checkCallback: (isChecking) => {
          const path = this.app.workspace.getActiveFile()?.path;
          if (!path || !hasSession(path)) return false;
          if (!isChecking) {
            endSession(path);
            new Notice("Python session ended. The next Run starts a new one.");
          }
          return true;
        },
      });
      this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
        // A session with a block still running is left for the sweep below, which ends it once the block is done.
        endSessionsWhere((notePath) => notePath === oldPath);
        for (const record of this.runs) {
          if (record.notePath === oldPath) record.notePath = file.path;
        }
        this.codeIntel.recheck(oldPath);
      }));
      // Obsidian knows a changed python property only once it has saved the note, which is later than the check after the edit.
      this.registerEvent(this.app.metadataCache.on("changed", (file) => this.codeIntel.recheck(file.path)));
      // Quitting Obsidian does not unload plugins, and a block left running would outlive the app.
      this.registerEvent(this.app.workspace.on("quit", (tasks) => {
        stopAllProcesses();
        if (this.codeIntelService) tasks.addPromise(this.codeIntelService.stop());
        for (const service of this.stoppingServices) tasks.addPromise(service.stop());
      }));
      // Obsidian's reload command starts the page anew without quitting or unloading, and does not wait.
      this.registerDomEvent(window, "pagehide", () => {
        stopAllProcesses();
        this.codeIntelService?.kill();
        for (const service of this.stoppingServices) service.kill();
      });
      this.registerInterval(window.setInterval(() => {
        const open = new Set<string>();
        this.app.workspace.iterateAllLeaves((leaf) => {
          if (leaf.view instanceof MarkdownView && leaf.view.file) open.add(leaf.view.file.path);
        });
        endSessionsWhere((notePath, idleMillis) => idleMillis > 30 * 60 * 1000 || !open.has(notePath));
      }, 60_000));
    }
    if (this.canOpenTerminal()) {
      this.registerView(
        TERMINAL_VIEW_TYPE,
        (leaf) => new TerminalView(leaf, () => this.isDarkCodeTheme(), () => this.getDefaultPython(), () => this.getVaultBasePath()),
      );
      this.addCommand({ id: "open-terminal", name: "Open a terminal", callback: () => void this.openTerminal() });
    }

    // At startup nothing has rendered yet; only notes already open when the plugin is enabled need a redraw.
    if (this.app.workspace.layoutReady) this.refreshOpenNotes();
  }

  onunload(): void {
    this.isLoaded = false;
    if (this.canRunCode()) stopAllProcesses();
    void this.codeIntelService?.stop();
    for (const service of this.stoppingServices) void service.stop();
    this.stoppingServices.clear();
    disposeHighlighter();
    this.restoreToggleComment?.();
    const bodies = new Set<HTMLElement>([document.body]);
    this.app.workspace.iterateAllLeaves((leaf) => {
      bodies.add(leaf.view.containerEl.ownerDocument.body);
    });
    for (const body of bodies) {
      body.classList.remove("code-extension-theme-light", "code-extension-theme-dark");
    }
    for (const record of this.runs) record.panel.remove();
    this.runs.clear();
    this.refreshOpenNotes();
  }
}
