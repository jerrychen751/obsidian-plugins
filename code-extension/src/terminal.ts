import { FitAddon } from "@xterm/addon-fit";
import { Terminal, type ITheme } from "@xterm/xterm";
import type { ChildProcessWithoutNullStreams } from "child_process";
import { ItemView, type WorkspaceLeaf } from "obsidian";
import oneDarkPro from "./OneDark-Pro.json";
import winterIsComingLight from "./winter-is-coming-light.json";
import ptyHelper from "./pty_helper.py";
import { startProcess, stopProcess } from "./runner";
import type { Writable } from "stream";

export const TERMINAL_VIEW_TYPE = "code-extension-terminal";

function buildTerminalTheme(isDark: boolean): ITheme {
  const colors = isDark ? oneDarkPro.colors : winterIsComingLight.colors;
  return {
    background: colors["terminal.background"],
    foreground: colors["terminal.foreground"],
    cursor: isDark ? oneDarkPro.colors["editorCursor.foreground"] : winterIsComingLight.colors["terminalCursor.foreground"],
    selectionBackground: colors["terminal.selectionBackground"],
    black: colors["terminal.ansiBlack"], red: colors["terminal.ansiRed"], green: colors["terminal.ansiGreen"], yellow: colors["terminal.ansiYellow"],
    blue: colors["terminal.ansiBlue"], magenta: colors["terminal.ansiMagenta"], cyan: colors["terminal.ansiCyan"], white: colors["terminal.ansiWhite"],
    brightBlack: colors["terminal.ansiBrightBlack"], brightRed: colors["terminal.ansiBrightRed"], brightGreen: colors["terminal.ansiBrightGreen"],
    brightYellow: colors["terminal.ansiBrightYellow"], brightBlue: colors["terminal.ansiBrightBlue"], brightMagenta: colors["terminal.ansiBrightMagenta"],
    brightCyan: colors["terminal.ansiBrightCyan"], brightWhite: colors["terminal.ansiBrightWhite"],
  };
}

// A shell in an Obsidian pane. xterm.js draws it, and pty_helper.py gives the shell a terminal to talk to.
export class TerminalView extends ItemView {
  // Set by the plugin before the view opens: the folder the shell starts in, and the python that runs the helper.
  static cwd = "";
  static python = "python3";

  child: ChildProcessWithoutNullStreams | undefined;
  terminal: Terminal | undefined;
  resizeObserver: ResizeObserver | undefined;
  isClosed = false;

  constructor(leaf: WorkspaceLeaf, private isDarkTheme: () => boolean) {
    super(leaf);
  }

  applyTheme(isDark: boolean): void {
    if (this.terminal) this.terminal.options.theme = buildTerminalTheme(isDark);
  }

  getViewType(): string {
    return TERMINAL_VIEW_TYPE;
  }

  getDisplayText(): string {
    return "Terminal";
  }

  getIcon(): string {
    return "terminal";
  }

  async onOpen(): Promise<void> {
    this.contentEl.empty();
    this.contentEl.addClass("code-extension-terminal");
    const terminal = new Terminal({
      fontFamily: getComputedStyle(document.body).getPropertyValue("--font-monospace") || "Menlo, monospace",
      fontSize: 13,
      cursorBlink: true,
      // Lets Option+key type characters such as Option+3 for #, as Terminal.app does by default.
      macOptionIsMeta: false,
      theme: buildTerminalTheme(this.isDarkTheme()),
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    // The padding sits on the pane and the terminal fills this inner element, so the fit measures a box without padding.
    const host = this.contentEl.createDiv({ cls: "code-extension-terminal-host" });
    terminal.open(host);
    fit.fit();
    this.terminal = terminal;

    const child = await this.startShell(terminal.rows, terminal.cols, (_code, error) => {
      terminal.write(`\r\n${error ?? ""}[The shell ended. Close this pane and open a new terminal.]\r\n`);
    });
    // The first start waits for the login shell's PATH, and the pane may have closed in that time.
    if (this.isClosed) return stopProcess(child);
    this.child = child;
    child.stdout.on("data", (text: string) => terminal.write(text));
    child.stderr.on("data", (text: string) => terminal.write(text.replace(/\n/g, "\r\n")));
    terminal.onData((text) => child.stdin.write(text));
    terminal.onResize(({ rows, cols }) => (child.stdio[3] as Writable).write(`${rows} ${cols}\n`));
    // The pane has no size while its tab is in the background, and fitting then would shrink the terminal to nothing.
    this.resizeObserver = new ResizeObserver(() => {
      if (host.clientWidth > 0 && host.clientHeight > 0) fit.fit();
    });
    this.resizeObserver.observe(host);
    terminal.focus();
  }

  startShell(rows: number, cols: number, onEnd: (code: number | null, error?: string) => void): Promise<ChildProcessWithoutNullStreams> {
    // With -I, Python takes no module from the folder of the note, where a file may be named like one of its own.
    return startProcess(TerminalView.python, ["-I", "-u", "-c", ptyHelper, process.env.SHELL || "/bin/zsh", String(rows), String(cols)], TerminalView.cwd, onEnd, true);
  }

  async onClose(): Promise<void> {
    this.isClosed = true;
    this.resizeObserver?.disconnect();
    if (this.child) stopProcess(this.child);
    this.terminal?.dispose();
  }
}
