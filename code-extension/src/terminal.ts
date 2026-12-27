import { FitAddon } from "@xterm/addon-fit";
import { Terminal, type ITheme } from "@xterm/xterm";
import type { ChildProcessWithoutNullStreams } from "child_process";
import { ItemView, type ViewStateResult, type WorkspaceLeaf } from "obsidian";
import oneDarkPro from "./OneDark-Pro.json";
import winterIsComingLight from "./winter-is-coming-light.json";
import ptyHelper from "./pty_helper.py";
import { startProcess, stopProcess } from "./runner";
import type { Writable } from "stream";

export const TERMINAL_VIEW_TYPE = "code-extension-terminal";

const HIGH_WATERMARK_BYTES = 64 * 1024;
const LOW_WATERMARK_BYTES = 16 * 1024;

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
  cwd = "";
  child: ChildProcessWithoutNullStreams | undefined;
  terminal: Terminal | undefined;
  fit: FitAddon | undefined;
  host: HTMLElement | undefined;
  resizeObserver: ResizeObserver | undefined;
  launchFallbackTimer: number | undefined;
  isClosed = false;
  hasStartedShell = false;

  constructor(
    leaf: WorkspaceLeaf,
    private isDarkTheme: () => boolean,
    private getDefaultPython: () => string,
    private getVaultBasePath: () => string,
  ) {
    super(leaf);
  }

  applyTheme(isDark: boolean): void {
    if (!this.terminal) return;
    this.terminal.options.theme = buildTerminalTheme(isDark);
    const fontFamily = getComputedStyle(document.body).getPropertyValue("--font-monospace").trim();
    if (fontFamily) this.terminal.options.fontFamily = fontFamily;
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

  override getState(): Record<string, unknown> {
    return this.cwd ? { cwd: this.cwd } : {};
  }

  override async setState(state: unknown, result: ViewStateResult): Promise<void> {
    if (typeof state === "object" && state !== null && typeof (state as { cwd?: unknown }).cwd === "string") {
      const next = (state as { cwd: string }).cwd.trim();
      if (next) this.cwd = next;
    }
    await super.setState(state, result);
    if (!this.hasStartedShell && !this.isClosed && this.terminal) {
      void this.launchShell();
    }
  }

  async onOpen(): Promise<void> {
    this.isClosed = false;
    this.hasStartedShell = false;
    this.contentEl.empty();
    this.contentEl.addClass("code-extension-terminal");
    const terminal = new Terminal({
      fontFamily: getComputedStyle(document.body).getPropertyValue("--font-monospace").trim() || "Menlo, monospace",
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
    this.fit = fit;
    this.host = host;
    terminal.onData((text) => {
      if (this.child && !this.isClosed) this.child.stdin.write(text);
    });
    terminal.onResize(({ rows, cols }) => {
      if (this.child && !this.isClosed) (this.child.stdio[3] as Writable | null)?.write(`${rows} ${cols}\n`);
    });
    // The pane has no size while its tab is in the background, and fitting then would shrink the terminal to nothing.
    this.resizeObserver = new ResizeObserver(() => {
      if (host.clientWidth > 0 && host.clientHeight > 0) fit.fit();
    });
    this.resizeObserver.observe(host);
    terminal.focus();
    // Fallback in case a caller opens the view without invoking setState afterwards.
    this.launchFallbackTimer = window.setTimeout(() => {
      this.launchFallbackTimer = undefined;
      if (!this.hasStartedShell && !this.isClosed && this.terminal) void this.launchShell();
    }, 0);
  }

  async launchShell(): Promise<void> {
    if (this.hasStartedShell || this.isClosed || !this.terminal) return;
    if (this.launchFallbackTimer !== undefined) {
      window.clearTimeout(this.launchFallbackTimer);
      this.launchFallbackTimer = undefined;
    }
    this.hasStartedShell = true;
    const terminal = this.terminal;
    const child = await this.startShell(terminal.rows, terminal.cols, (_code, error) => {
      this.child = undefined;
      this.resizeObserver?.disconnect();
      if (!this.isClosed) {
        terminal.write(`\r\n${error ?? ""}[The shell ended. Close this pane and open a new terminal.]\r\n`);
      }
    });
    // The first start waits for the login shell's PATH, and the pane may have closed in that time.
    if (this.isClosed) return stopProcess(child);
    this.child = child;
    const attachBackpressure = (stream: NodeJS.ReadableStream, mapText?: (text: string) => string): void => {
      let pendingBytes = 0;
      stream.on("data", (raw: string) => {
        const text = mapText ? mapText(raw) : raw;
        pendingBytes += text.length;
        if (pendingBytes > HIGH_WATERMARK_BYTES) stream.pause();
        terminal.write(text, () => {
          pendingBytes = Math.max(0, pendingBytes - text.length);
          if (pendingBytes < LOW_WATERMARK_BYTES) stream.resume();
        });
      });
    };
    attachBackpressure(child.stdout);
    attachBackpressure(child.stderr, (text) => text.replace(/\n/g, "\r\n"));
    if (this.host && this.fit && this.host.clientWidth > 0 && this.host.clientHeight > 0) {
      this.fit.fit();
      (child.stdio[3] as Writable | null)?.write(`${terminal.rows} ${terminal.cols}\n`);
    }
  }

  startShell(rows: number, cols: number, onEnd: (code: number | null, error?: string) => void): Promise<ChildProcessWithoutNullStreams> {
    const fs = require("fs") as typeof import("fs");
    const fallback = this.getVaultBasePath();
    const cwd = this.cwd && fs.existsSync(this.cwd) ? this.cwd : fallback;
    // With -I, Python takes no module from the folder of the note, where a file may be named like one of its own.
    return startProcess(this.getDefaultPython(), ["-I", "-u", "-c", ptyHelper, process.env.SHELL || "/bin/sh", String(rows), String(cols)], cwd, onEnd, true);
  }

  async onClose(): Promise<void> {
    this.isClosed = true;
    this.hasStartedShell = false;
    if (this.launchFallbackTimer !== undefined) {
      window.clearTimeout(this.launchFallbackTimer);
      this.launchFallbackTimer = undefined;
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = undefined;
    const running = this.child;
    this.child = undefined;
    if (running) stopProcess(running);
    this.terminal?.dispose();
    this.terminal = undefined;
    this.fit = undefined;
    this.host = undefined;
  }
}
