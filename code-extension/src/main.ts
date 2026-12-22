import { syntaxTree } from "@codemirror/language";
import { Prec, type Text } from "@codemirror/state";
import { keymap, type EditorView } from "@codemirror/view";
import { base64ToArrayBuffer, FileSystemAdapter, MarkdownView, Modal, Notice, Platform, Plugin, PluginSettingTab, Setting, type App, type Editor, type TFile } from "obsidian";
import { createBlockExtensions, decorateRenderedBlocks, indentCodeLines, refreshBlocksEffect, toggleCodeComment } from "./blocks";
import { findCodeBlocks } from "./code-intel/fences";
import { findProgram } from "./code-intel/locate";
import type { CodeIntelService, Note } from "./code-intel/service";
import { buildOutputEdit, findBlock, findBlocks, OUTPUT_LANGUAGE } from "./fence";
import { editorHighlighter, findRunGrammar, highlightRenderedCode } from "./highlight";
import { createCodeIntelExtension, startCodeIntelService } from "./intel";
import { createOutputPanel, type OutputPanel } from "./output";
import { TERMINAL_VIEW_TYPE, TerminalView } from "./terminal";
import { DEFAULT_COMMANDS, endSession, endSessionsWhere, hasSession, loadShellPath, runBlock, runInSession, stopAllProcesses, type RunEvent, type RunHandle } from "./runner";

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
  // Stands for the present text of the dialog. Earlier versions saved hasSeenRunWarning, for a text that did not mention the checks.
  hasAgreedToRun: boolean;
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

const DEFAULT_SETTINGS: Settings = {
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
  hasAgreedToRun: false,
  saveOutput: true,
  timeoutSeconds: 120,
  usePythonSessions: true,
  pythonPath: "",
  commands: DEFAULT_COMMANDS,
  enableCodeIntel: true,
  joinPythonBlocks: true,
  serverIdleMinutes: 5,
  clangdPath: "",
  basedpyrightPath: "",
  tsserverPath: "",
};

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
  constructor(app: App, private plugin: CodeExtension) {
    super(app, plugin);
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
      text.setPlaceholder(placeholder).setValue(this.plugin.settings[key]).onChange(async (value) => {
        this.plugin.settings[key] = value.trim();
        await this.plugin.saveSettings();
      }));
  }

  addNumber(key: "indentSize" | "timeoutSeconds" | "serverIdleMinutes", name: string, desc: string, max: number): void {
    new Setting(this.containerEl).setName(name).setDesc(desc).addText((text) =>
      text.setValue(String(this.plugin.settings[key])).onChange(async (value) => {
        const number = Number(value);
        if (!Number.isInteger(number) || number < 1 || number > max) return;
        this.plugin.settings[key] = number;
        await this.plugin.saveSettings();
      }));
  }

  display(): void {
    const { settings } = this.plugin;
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
      "Inside a code block, Obsidian's Toggle comment command (Cmd+/) adds or removes the language's comment marker instead of %%.");

    if (!this.plugin.canRunCode()) return;
    new Setting(this.containerEl).setName("Running code").setHeading();
    this.addToggle("enableRun", "Show the Run button", "Code you run has your full permissions: it can read and delete your files and use the network. No code from a note runs until you click Run.");
    this.addToggle("saveOutput", "Save output in the note", "Writes what a block prints into an output block below it. Add nosave to a fence line to keep one block's output out of the note.");
    this.addNumber("timeoutSeconds", "Time limit", "Seconds before a run that is not a Python session is stopped, from 1 to 3600.", 3600);
    this.addToggle("usePythonSessions", "Keep a Python session per note", "Python blocks in one note share variables, as cells in a notebook do. The session ends after 30 idle minutes or when the note closes.");
    this.addPath("pythonPath", "Python interpreter", "Path to python, used when the note has no python property and no .venv folder at or above it. Empty means python3 from your shell.", "python3");
    for (const grammar of Object.keys(DEFAULT_COMMANDS)) {
      new Setting(this.containerEl).setName(`Command for ${grammar}`).setDesc("{file} is the temporary file that holds the block. Empty removes the Run button." + (grammar === "shellscript" ? " Blocks marked bash, sh, shell and zsh all run with this command." : ""))
        .addText((text) => text.setValue(settings.commands[grammar] ?? "").onChange(async (value) => {
          settings.commands = { ...settings.commands, [grammar]: value };
          await this.plugin.saveSettings();
        }));
    }

    new Setting(this.containerEl).setName("Checking code").setHeading();
    this.addToggle("enableCodeIntel", "Check code and explain names",
      "While you edit a note, underlines errors, warnings and unknown names in its CUDA, C++, C, Python, TypeScript and JavaScript blocks, and shows the signature and documentation of the name under the mouse. Nothing in the note is run or changed.");
    this.addToggle("joinPythonBlocks", "Read the Python blocks of a note as one file", "A name from one block is known in the blocks below it. Turn this off to check each block by itself.");
    this.addNumber("serverIdleMinutes", "Stop language servers after", "Minutes without use, from 1 to 240. The next check starts them again.", 240);
    const searched = "Empty means that it is searched for.";
    this.addPath("clangdPath", "clangd", `Path to the language server for CUDA, C++ and C. It comes with: brew install llvm. ${searched}`, "clangd");
    this.addPath("basedpyrightPath", "basedpyright-langserver", `Path to the language server for Python. It comes with: uv tool install basedpyright. ${searched}`, "basedpyright-langserver");
    this.addPath("tsserverPath", "tsserver.js", `Path to the language server for TypeScript and JavaScript, which comes with VS Code and with TypeScript up to version 6. It needs Node.js. ${searched}`, "tsserver.js");
  }

  // The servers start again only once all changes are made, and not for each letter of a path.
  hide(): void {
    this.plugin.startCodeIntel();
  }
}

class RunWarningModal extends Modal {
  constructor(app: App, private onAccept: () => void) {
    super(app);
  }

  onOpen(): void {
    this.setTitle("Run code from your notes?");
    this.contentEl.createEl("p", {
      text: "Code you run has your full permissions. It can read, change and delete any file you can, and it can use the network. Nothing limits it. Read a block before you run it, above all when you pasted it from somewhere else.",
    });
    this.contentEl.createEl("p", {
      text: "A Python block runs with the interpreter named in the note's python property, or the one in a .venv folder at or above the note, when either exists. Once you agree, the plugin also starts that interpreter as soon as you open the note, to check its code for mistakes. The programs that do the checking follow their own settings files, such as .clangd, next to the note or in a folder above it, and those can make them run other programs.",
    });
    new Setting(this.contentEl)
      .addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((button) => button.setButtonText("Run code").setCta().onClick(() => {
        this.close();
        this.onAccept();
      }));
  }
}

function expandHome(path: string): string {
  return path.trim().replace(/^~(?=\/)/, (require("os") as typeof import("os")).homedir());
}

export default class CodeExtension extends Plugin {
  settings: Settings = DEFAULT_SETTINGS;
  runs = new Set<RunRecord>();
  codeIntel = createCodeIntelExtension({
    getService: () => this.codeIntelService,
    createNote: (file, text) => this.createNote(file, text),
  });
  codeIntelService: CodeIntelService | undefined;
  // The settings that the running service was started with.
  codeIntelSettings: string | undefined;
  shownProblems = new Set<string>();
  // Puts Obsidian's own comment command back when the plugin unloads.
  restoreToggleComment: (() => void) | undefined;

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.applyColorTheme();
    this.refreshOpenNotes();
  }

  // Starts, restarts or stops the checks to match the settings. The language servers themselves start with the first block that needs them.
  startCodeIntel(): void {
    const { enableCodeIntel, joinPythonBlocks, serverIdleMinutes, clangdPath, basedpyrightPath, tsserverPath, pythonPath, enableRun } = this.settings;
    const settings = JSON.stringify([enableCodeIntel, joinPythonBlocks, serverIdleMinutes, clangdPath, basedpyrightPath, tsserverPath, pythonPath, enableRun]);
    if (settings === this.codeIntelSettings || !this.canRunCode()) return;
    this.codeIntelSettings = settings;
    this.shownProblems.clear();
    void this.codeIntelService?.stop();
    this.codeIntelService = enableCodeIntel ? startCodeIntelService(this, (notePath) => this.codeIntel.showFindings(notePath)) : undefined;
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

  // Run and the terminal start zsh and Python's pty module, and were only ever tried on a Mac.
  canRunCode(): boolean {
    return Platform.isDesktopApp && Platform.isMacOS;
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

  // The interpreter from the settings, or else the shell's python3.
  getDefaultPython(): string {
    return expandHome(this.settings.pythonPath) || "python3";
  }

  // The python property of the note, then a .venv at or above the note, then the default. A relative path starts at the folder of the note.
  resolvePython(file: TFile, vaultPath: string): string {
    const path = require("path") as typeof import("path");
    const fromNote: unknown = this.app.metadataCache.getFileCache(file)?.frontmatter?.python;
    let python = typeof fromNote === "string" ? expandHome(fromNote) : "";
    for (let folder = file.parent; folder && python === ""; folder = folder.parent) {
      const candidate = path.join(vaultPath, folder.path, ".venv/bin/python");
      if ((require("fs") as typeof import("fs")).existsSync(candidate)) python = candidate;
    }
    python ||= this.getDefaultPython();
    return python.includes("/") ? path.resolve(path.dirname(path.join(vaultPath, file.path)), python) : python;
  }

  // Puts together what the checks need to know about a note.
  async createNote(file: TFile, text: string): Promise<Note> {
    const path = require("path") as typeof import("path");
    const { adapter } = this.app.vault;
    const vaultPath = adapter instanceof FileSystemAdapter ? adapter.getBasePath() : "";
    // No file of the vault counts, such as a .clangd or a .venv, until running code from notes was allowed.
    const isRunAllowed = this.settings.hasAgreedToRun && this.canRunBlocks();
    const note: Note = { id: file.path, text, folder: isRunAllowed ? path.dirname(path.join(vaultPath, file.path)) : undefined };
    if (!findCodeBlocks(text).some(({ language }) => language === "python")) return note;
    const env = { PATH: await loadShellPath() };
    const python = isRunAllowed ? this.resolvePython(file, vaultPath) : this.getDefaultPython();
    const pythonPath = findProgram(python, { env, statSync: (require("fs") as typeof import("fs")).statSync });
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
    const block = findBlock(text.split("\n"), code, hintLine);
    const grammar = block ? findRunGrammar(block.fence.language) : undefined;
    const command = grammar ? this.settings.commands[grammar]?.trim() : undefined;
    if (!block || !grammar || !command) return null;
    if (!this.settings.hasAgreedToRun) {
      new RunWarningModal(this.app, () => {
        this.settings.hasAgreedToRun = true;
        void this.saveData(this.settings).then(() => this.startRun(notePath, code, hintLine)).then(() => this.refreshOpenNotes());
        // From now on an interpreter that a note names counts for its checks too.
        this.codeIntel.refresh();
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
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) return;
    const folder = this.app.workspace.getActiveFile()?.parent?.path ?? "";
    TerminalView.cwd = (require("path") as typeof import("path")).join(adapter.getBasePath(), folder);
    TerminalView.python = this.getDefaultPython();
    const leaf = this.app.workspace.getLeaf("split", "horizontal");
    await leaf.setViewState({ type: TERMINAL_VIEW_TYPE, active: true });
    await this.app.workspace.revealLeaf(leaf);
  }

  // Returns false when the block is no longer in the note, so the caller keeps the panel.
  async saveOutput(file: TFile, record: RunRecord): Promise<boolean> {
    const { panel } = record;
    const images: TFile[] = [];
    for (const [i, base64] of panel.images.entries()) {
      const path = await this.app.fileManager.getAvailablePathForAttachment(`code-output-${Date.now()}-${i}.png`, file.path);
      images.push(await this.app.vault.createBinary(path, base64ToArrayBuffer(base64)));
    }
    let oldImages: string[] | undefined;
    let blockLine = -1;
    const buildChange = (text: string, isTracked: boolean) => {
      const lines = text.split("\n");
      // An open editor keeps record.line on the block. No editor follows a note that is closed or in reading view,
      // or one opened for editing after the run began, and there the block is searched for by its code.
      const tracked = isTracked ? findBlocks(lines).find((each) => each.beginLine === record.line && each.fence.language !== OUTPUT_LANGUAGE) : undefined;
      const block = tracked?.code === record.code ? tracked : (isTracked && record.line === -1 ? null : findBlock(lines, record.code, record.line));
      if (!block) return null;
      blockLine = block.beginLine;
      const edit = buildOutputEdit(lines, block, panel.readText(200), images.map((image) => image.name));
      oldImages = edit.oldImages;
      // The line-based edit becomes one replacement over the whole text.
      const getOffset = (line: number): number => lines.slice(0, line).reduce((sum, each) => sum + each.length + 1, 0);
      // Past the last line there is no newline to start from, so the insert brings its own.
      if (edit.fromLine >= lines.length) return { from: text.length, to: text.length, insert: edit.newLines.map((line) => "\n" + line).join("") };
      const from = getOffset(edit.fromLine);
      if (edit.toLine >= lines.length) return { from, to: text.length, insert: edit.newLines.join("\n") };
      return { from, to: getOffset(edit.toLine), insert: edit.newLines.map((line) => line + "\n").join("") };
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
        shift = change.insert.split("\n").length - text.slice(change.from, change.to).split("\n").length;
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
    if (this.restoreToggleComment) return;
    const editor = this.app.workspace.getActiveViewOfType(MarkdownView)?.editor as (Editor & { cm?: EditorView; toggleComment?: () => void }) | undefined;
    let owner: object | null = editor ?? null;
    while (owner && !Object.prototype.hasOwnProperty.call(owner, "toggleComment")) owner = Object.getPrototypeOf(owner) as object | null;
    if (!editor || !owner) return;
    const holder = owner as { toggleComment: (this: Editor & { cm?: EditorView }, ...args: unknown[]) => unknown };
    const original = holder.toggleComment;
    const plugin = this;
    const runToggleComment: typeof original = function (...args) {
      if (plugin.settings.commentWithShortcut && this.cm && toggleCodeComment(this.cm)) return;
      return original.apply(this, args);
    };
    holder.toggleComment = runToggleComment;
    this.restoreToggleComment = () => {
      // Another plugin may have wrapped the method since, and putting the original back would remove its wrap.
      if (holder.toggleComment === runToggleComment) holder.toggleComment = original;
    };
  }

  async onload(): Promise<void> {
    const saved = (await this.loadData()) as Partial<Settings> | null;
    const colorTheme: ColorTheme = saved?.colorTheme === "light" || saved?.colorTheme === "dark" ? saved.colorTheme : "auto";
    this.settings = { ...DEFAULT_SETTINGS, ...saved, colorTheme, commands: { ...DEFAULT_COMMANDS, ...saved?.commands } };
    this.applyColorTheme();
    this.registerEvent(this.app.workspace.on("css-change", () => this.applyColorTheme()));
    this.registerEvent(this.app.workspace.on("window-open", () => this.applyColorTheme()));
    this.addSettingTab(new CodeExtensionSettingTab(this.app, this));
    this.registerMarkdownPostProcessor(highlightRenderedCode);
    this.registerMarkdownPostProcessor((el, context) => decorateRenderedBlocks(this, el, context));
    this.registerEditorExtension([
      editorHighlighter,
      createBlockExtensions(this),
      this.canRunCode() ? this.codeIntel.extension : [],
      Prec.high(keymap.of([
        { key: "Enter", run: (view) => this.insertCodeNewline(view) },
        { key: "Tab", run: (view) => indentCodeLines(this, view, false), shift: (view) => indentCodeLines(this, view, true) },
      ])),
    ]);
    this.startCodeIntel();
    // The editor class is only reachable through an open note, so the wrap waits for the first one.
    this.app.workspace.onLayoutReady(() => this.wrapToggleComment());
    this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.wrapToggleComment()));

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
    if (this.canRunCode()) {
      // A terminal pane that Obsidian restores at startup has no note to take a folder from, so it starts at the vault root.
      const adapter = this.app.vault.adapter;
      if (adapter instanceof FileSystemAdapter) TerminalView.cwd = adapter.getBasePath();
      TerminalView.python = this.getDefaultPython();
      this.registerView(TERMINAL_VIEW_TYPE, (leaf) => new TerminalView(leaf, () => this.isDarkCodeTheme()));
      this.addCommand({ id: "open-terminal", name: "Open a terminal", callback: () => void this.openTerminal() });
    }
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
    }));
    // Obsidian's reload command starts the page anew without quitting or unloading, and does not wait.
    this.registerDomEvent(window, "pagehide", () => {
      stopAllProcesses();
      this.codeIntelService?.kill();
    });
    this.registerInterval(window.setInterval(() => {
      const open = new Set<string>();
      this.app.workspace.iterateAllLeaves((leaf) => {
        if (leaf.view instanceof MarkdownView && leaf.view.file) open.add(leaf.view.file.path);
      });
      endSessionsWhere((notePath, idleMillis) => idleMillis > 30 * 60 * 1000 || !open.has(notePath));
    }, 60_000));

    // At startup nothing has rendered yet; only notes already open when the plugin is enabled need a redraw.
    if (this.app.workspace.layoutReady) this.refreshOpenNotes();
  }

  onunload(): void {
    stopAllProcesses();
    void this.codeIntelService?.stop();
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
