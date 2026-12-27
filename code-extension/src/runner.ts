import type { ChildProcess, ChildProcessWithoutNullStreams } from "child_process";
import type { Writable } from "stream";
import { DEFAULT_COMMANDS, getDefaultCommands, substituteCommand } from "./command";
import sessionDriver from "./session_driver.py";

export { DEFAULT_COMMANDS, getDefaultCommands, substituteCommand };

export type RunEvent =
  | { type: "stdout"; text: string }
  | { type: "stderr"; text: string }
  | { type: "image"; base64: string }
  // wasSkipped marks a block that never started, so whatever the note holds from its last run still stands.
  | { type: "exit"; code: number | null; wasSkipped?: boolean };

export interface RunHandle {
  stop(): void;
}

const MAX_DRIVER_LINE_BYTES = 16 * 1024 * 1024;
const live = new Set<ChildProcess>();
const liveFolders = new Set<string>();

// Node modules load inside the functions that need them: a top-level import would run on a phone, where they do not exist.
function loadChildProcess(): typeof import("child_process") {
  return require("child_process") as typeof import("child_process");
}

let shellPath: Promise<string> | undefined;
let shellPathRetryTimer: number | undefined;
let isShuttingDown = false;

export function resetRunnerState(): void {
  isShuttingDown = false;
  shellPath = undefined;
  if (shellPathRetryTimer !== undefined) {
    window.clearTimeout(shellPathRetryTimer);
    shellPathRetryTimer = undefined;
  }
}

function getShellPathCommand(): { executable: string; args: string[] } {
  const fallback = process.platform === "darwin" ? "/bin/zsh" : "/bin/sh";
  const executable = process.env.SHELL?.trim() || fallback;
  const name = executable.split("/").pop()?.toLowerCase() ?? "";
  if (name === "zsh") {
    return { executable, args: ["-lic", 'printf "__CE_PATH_START__%s__CE_PATH_END__\\n" "$PATH"'] };
  }
  if (name === "fish") {
    return { executable, args: ["-lc", 'printf "__CE_PATH_START__%s__CE_PATH_END__\\n" (string join ":" $PATH)'] };
  }
  return { executable, args: ["-lc", 'printf "__CE_PATH_START__%s__CE_PATH_END__\\n" "$PATH"'] };
}

// Asks the login shell for its PATH, and again a minute after it gave none.
function askShellForPath(): Promise<string> {
  if (process.platform === "win32") {
    return Promise.resolve(process.env.PATH ?? process.env.Path ?? "");
  }
  return new Promise((resolve) => {
    const { executable, args } = getShellPathCommand();
    // A startup file that waits for input would hold every run, so it gets none. A program that it starts can hang too, and ends with the group of the shell.
    const shell = loadChildProcess().spawn(executable, args, { detached: true, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    live.add(shell);
    const timer = window.setTimeout(() => {
      // An interactive zsh ignores SIGTERM.
      signalGroup(shell, "SIGKILL");
      // A daemon that a startup file started is in no group of the shell, and "close" would wait for it as long as it keeps the output open.
      shell.stdout.destroy();
    }, 20_000);
    let output = "";
    let found: string | undefined;
    shell.stdout.setEncoding("utf8").on("data", (text: string) => {
      // The PATH comes last, so what a startup file prints before it is not kept.
      output = (output + text).slice(-100_000);
      found = /__CE_PATH_START__(.+?)__CE_PATH_END__\n/.exec(output)?.[1];
      if (!found) return;
      shell.stdout.destroy();
      resolve(found);
    });
    // "close" follows, also when the shell could not start.
    shell.on("error", () => undefined);
    shell.on("close", (code, signal) => {
      window.clearTimeout(timer);
      live.delete(shell);
      if (found) return;
      console.error(`Code Extension: the login shell gave no PATH, so programs from Homebrew or nvm may not be found. It ended with ${code ?? signal}.`);
      if (!isShuttingDown) {
        if (shellPathRetryTimer !== undefined) window.clearTimeout(shellPathRetryTimer);
        shellPathRetryTimer = window.setTimeout(() => {
          shellPathRetryTimer = undefined;
          shellPath = undefined;
        }, 60_000);
      }
      resolve(process.env.PATH ?? "/usr/bin:/bin");
    });
  });
}

// An app opened from the Dock gets a short PATH without Homebrew or nvm, so the login shell is asked for its own.
export async function loadShellPath(): Promise<string> {
  // Everything that starts a program waits here first, and nothing may start any more once all was stopped.
  if (!isShuttingDown) {
    const found = await (shellPath ??= askShellForPath());
    if (!isShuttingDown) return found;
  }
  return new Promise(() => undefined);
}

// The negative pid addresses the whole process group on POSIX, so a compiler or a program the block started stops too.
function signalGroup(child: ChildProcess, signal: "SIGTERM" | "SIGKILL" | "SIGINT"): void {
  // Once a process has ended, the OS may give its number to another program.
  if (child.pid === undefined || !live.has(child)) return;
  if (process.platform === "win32") {
    if (signal === "SIGINT") {
      try {
        child.kill("SIGINT");
      } catch {
        // The process already exited.
      }
      return;
    }
    try {
      const killer = loadChildProcess().spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      killer.on("error", () => {
        try {
          child.kill();
        } catch {
          // The process already exited.
        }
      });
    } catch {
      try {
        child.kill();
      } catch {
        // The process already exited.
      }
    }
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    // The process already exited.
  }
}

export function stopProcess(child: ChildProcessWithoutNullStreams): void {
  signalGroup(child, "SIGTERM");
  if (process.platform === "win32") return;
  const killTimer = window.setTimeout(() => signalGroup(child, "SIGKILL"), 2000);
  child.once("close", () => window.clearTimeout(killTimer));
}

// hasControlPipe opens a fourth pipe, which the terminal uses to send the pane's size.
// onClose gets a message in place of an exit code when the command could not start.
export async function startProcess(
  command: string,
  args: string[],
  cwd: string,
  onClose: (code: number | null, error?: string) => void,
  hasControlPipe = false,
  extraEnv?: Record<string, string>,
  windowsVerbatimArguments = false,
): Promise<ChildProcessWithoutNullStreams> {
  const resolvedPath = await loadShellPath();
  const env: NodeJS.ProcessEnv = { ...process.env, PYTHONIOENCODING: "utf-8", TERM: "xterm-256color", ...extraEnv };
  if (process.platform === "win32") {
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === "path") delete env[key];
    }
  }
  env.PATH = resolvedPath;
  if (process.platform !== "win32" && !env.LANG && !env.LC_CTYPE) env.LANG = "en_US.UTF-8";
  // detached puts the child in its own process group on POSIX, so one signal reaches it and everything it started.
  const child = loadChildProcess().spawn(command, args, {
    cwd,
    env,
    detached: process.platform !== "win32",
    windowsHide: true,
    ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    stdio: hasControlPipe ? ["pipe", "pipe", "pipe", "pipe"] : "pipe",
  }) as ChildProcessWithoutNullStreams;
  live.add(child);
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  let isClosed = false;
  const close = (code: number | null, error?: string): void => {
    if (isClosed) return;
    isClosed = true;
    live.delete(child);
    onClose(code, error);
  };
  child.on("close", (code) => close(code));
  // When the command cannot start at all, "error" fires before "close", and the first of the two wins.
  child.on("error", (error) => close(null, `Could not start ${command}: ${error.message}\n`));
  child.stdin.on("error", () => undefined);
  if (hasControlPipe) (child.stdio[3] as Writable | null)?.on("error", () => undefined);
  return child;
}

export function canRun(commands: Record<string, string>, grammar: string | undefined): grammar is string {
  return grammar !== undefined && (commands[grammar] ?? "").trim() !== "";
}

function removeFolderQuietly(folder: string): void {
  liveFolders.delete(folder);
  try {
    (require("fs") as typeof import("fs")).rmSync(folder, { recursive: true, force: true });
  } catch {
    // Folder may already be removed or locked briefly on Windows.
  }
}

// Runs one block from a temporary file in a fresh process.
export function runBlock(command: string, grammar: string, code: string, cwd: string, python: string, timeoutSeconds: number, onEvent: (event: RunEvent) => void): RunHandle {
  const fs = require("fs") as typeof import("fs");
  const path = require("path") as typeof import("path");
  const extensions: Record<string, string> = { python: "py", javascript: "js", typescript: "ts", shellscript: "sh", cpp: "cpp", c: "c" };
  let child: ChildProcessWithoutNullStreams | undefined;
  let folder: string | undefined;
  let isStopped = false;
  let isFinished = false;
  let timer = 0;
  const finish = (exitCode: number | null, error?: string, wasSkipped = false): void => {
    if (isFinished) return;
    isFinished = true;
    window.clearTimeout(timer);
    if (folder !== undefined) removeFolderQuietly(folder);
    if (error) onEvent({ type: "stderr", text: error });
    onEvent({ type: "exit", code: exitCode, wasSkipped });
  };
  const start = async (): Promise<void> => {
    // The file is written after the wait for the PATH, because nobody would delete it if all was stopped meanwhile.
    await loadShellPath();
    if (isStopped) return;
    folder = fs.mkdtempSync(path.join((require("os") as typeof import("os")).tmpdir(), "code-extension-"));
    liveFolders.add(folder);
    const file = path.join(folder, "main." + (extensions[grammar] ?? "txt"));
    fs.writeFileSync(file, code);
    const line = substituteCommand(command, process.platform);
    const started = process.platform === "win32"
      ? await startProcess(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/v:on", "/c", `"${line}"`], cwd, finish, false, { CE_FILE: file, CE_PYTHON: python }, true)
      : await startProcess("/bin/sh", ["-c", line, "--", file, python], cwd, finish);
    if (isStopped) {
      stopProcess(started);
      return;
    }
    child = started;
    // Without this a block that reads input would wait until the time limit.
    started.stdin.end();
    started.stdout.on("data", (text) => onEvent({ type: "stdout", text }));
    started.stderr.on("data", (text) => onEvent({ type: "stderr", text }));
    timer = window.setTimeout(() => {
      onEvent({ type: "stderr", text: `\nStopped after the ${timeoutSeconds} second limit.\n` });
      stopProcess(started);
    }, timeoutSeconds * 1000);
  };
  start().catch((error: Error) => finish(null, `Could not start the block: ${error.message}\n`, true));
  return {
    stop: () => {
      isStopped = true;
      if (child) return stopProcess(child);
      finish(null, undefined, true);
    },
  };
}

// Python sessions: one long-lived interpreter per note, so a later block sees an earlier block's variables.

interface QueuedBlock {
  code: string;
  onEvent: (event: RunEvent) => void;
  blockId?: number;
  hasSentInterrupt?: boolean;
  // A block is finished once the driver has reported its exit and the last of its output has arrived, in either order.
  exit?: RunEvent;
  isOutputDone?: boolean;
}

interface Session {
  python: string;
  endMarker: string;
  sentBlockCount: number;
  child: Promise<ChildProcessWithoutNullStreams>;
  // The first block is the one the interpreter is running. The rest wait here, so Stop can drop one before it starts.
  queue: QueuedBlock[];
  lastUsed: number;
}

const sessions = new Map<string, Session>();

function readDriverMessage(line: string): RunEvent | null {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof message !== "object" || message === null) return null;
  const { type, text, base64, code } = message as Record<string, unknown>;
  if ((type === "stdout" || type === "stderr") && typeof text === "string") return { type, text };
  if (type === "image" && typeof base64 === "string") return { type, base64 };
  if (type === "exit" && typeof code === "number") return { type, code };
  return null;
}

function stopSession(notePath: string, target: Session): void {
  if (sessions.get(notePath) === target) sessions.delete(notePath);
  void target.child.then(stopProcess);
}

export function endSession(notePath: string): void {
  const session = sessions.get(notePath);
  if (!session) return;
  stopSession(notePath, session);
}

function sendFirstBlock(session: Session): void {
  const first = session.queue[0];
  if (!first) return;
  first.blockId = ++session.sentBlockCount;
  void session.child.then((child) => child.stdin.write(JSON.stringify({ code: first.code }) + "\n"));
}

function finishFirstBlock(session: Session): void {
  const first = session.queue[0];
  if (!first?.exit || !first.isOutputDone) return;
  session.queue.shift();
  // Idle time counts from the end of the last block, so a long run does not use it up.
  session.lastUsed = Date.now();
  first.onEvent(first.exit);
  sendFirstBlock(session);
}

function findLongestPrefixOverlap(text: string, targets: string[]): number {
  let keep = 0;
  for (const target of targets) {
    const maxLen = Math.min(text.length, target.length - 1);
    for (let len = maxLen; len > keep; len--) {
      if (target.startsWith(text.slice(text.length - len))) {
        keep = len;
        break;
      }
    }
  }
  return keep;
}

function generateEndMarker(): string {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `__CE_END_${hex}__`;
}

function startSession(notePath: string, python: string, cwd: string): Session {
  const endMarker = generateEndMarker();
  const session: Session = {
    python,
    endMarker,
    sentBlockCount: 0,
    queue: [],
    lastUsed: Date.now(),
    child: startProcess(python, ["-u", "-c", sessionDriver], cwd, (_code, error) => {
      if (sessions.get(notePath) === session) sessions.delete(notePath);
      session.queue.splice(0).forEach((block, i) => {
        block.onEvent({ type: "stderr", text: error ?? "\nThe Python session ended, so its variables are lost.\n" });
        block.onEvent({ type: "exit", code: null, wasSkipped: i > 0 });
      });
    }, false, { CE_END_MARKER: endMarker }),
  };
  void session.child.then((child) => {
    let tail = "";
    child.stdout.on("data", (chunk: string) => {
      if (tail.length + chunk.length > MAX_DRIVER_LINE_BYTES && !chunk.includes("\n")) {
        session.queue[0]?.onEvent({ type: "stderr", text: "\nThe Python session produced a protocol line larger than 16 MB and was restarted.\n" });
        stopSession(notePath, session);
        return;
      }
      // A chunk can end in the middle of a line, and the unfinished part waits for the next chunk.
      const lines = (tail + chunk).split("\n");
      tail = lines.pop() ?? "";
      if (tail.length > MAX_DRIVER_LINE_BYTES) {
        session.queue[0]?.onEvent({ type: "stderr", text: "\nThe Python session produced a protocol line larger than 16 MB and was restarted.\n" });
        stopSession(notePath, session);
        return;
      }
      for (const line of lines) {
        const event = readDriverMessage(line);
        const first = session.queue[0];
        if (!event || !first) continue;
        if (event.type === "exit") {
          first.exit = event;
          finishFirstBlock(session);
        } else first.onEvent(event);
      }
    });
    // Text here bypassed the driver: a crash of the interpreter itself, or a program the block started.
    // The driver writes a per-session nonce marker after each block so the plugin knows all stderr arrived.
    let stderrTail = "";
    child.stderr.on("data", (chunk: string) => {
      stderrTail += chunk;
      while (stderrTail.length > 0) {
        const first = session.queue[0];
        if (!first || first.blockId === undefined) {
          if (stderrTail.length > 65_536) stderrTail = stderrTail.slice(-4096);
          break;
        }
        const markerLf = `${session.endMarker}:${first.blockId}\n`;
        const markerCrlf = `${session.endMarker}:${first.blockId}\r\n`;
        const lfAt = stderrTail.indexOf(markerLf);
        const crlfAt = stderrTail.indexOf(markerCrlf);
        let matchAt = -1;
        let matchLen = 0;
        if (crlfAt !== -1 && (lfAt === -1 || crlfAt <= lfAt)) {
          matchAt = crlfAt;
          matchLen = markerCrlf.length;
        } else if (lfAt !== -1) {
          matchAt = lfAt;
          matchLen = markerLf.length;
        }
        if (matchAt !== -1) {
          const before = stderrTail.slice(0, matchAt);
          if (before !== "") first.onEvent({ type: "stderr", text: before });
          stderrTail = stderrTail.slice(matchAt + matchLen);
          first.isOutputDone = true;
          finishFirstBlock(session);
          continue;
        }
        const keep = findLongestPrefixOverlap(stderrTail, [markerLf, markerCrlf]);
        const safe = stderrTail.slice(0, stderrTail.length - keep);
        stderrTail = stderrTail.slice(stderrTail.length - keep);
        if (safe !== "") first.onEvent({ type: "stderr", text: safe });
        break;
      }
    });
  });
  const maxSessions = 3;
  if (sessions.size >= maxSessions) {
    // A session in the middle of a block is never ended to make room, so the count can pass the limit.
    const oldest = [...sessions].filter(([, each]) => each.queue.length === 0).sort(([, a], [, b]) => a.lastUsed - b.lastUsed)[0];
    if (oldest) endSession(oldest[0]);
  }
  sessions.set(notePath, session);
  return session;
}

export function runInSession(notePath: string, python: string, code: string, cwd: string, onEvent: (event: RunEvent) => void): RunHandle {
  let session = sessions.get(notePath);
  // A different interpreter for the same note means the environment changed, so the old variables no longer apply.
  if (session && session.python !== python) {
    endSession(notePath);
    session = undefined;
  }
  session ??= startSession(notePath, python, cwd);
  const block: QueuedBlock = { code, onEvent };
  session.queue.push(block);
  session.lastUsed = Date.now();
  if (session.queue.length === 1) sendFirstBlock(session);
  return {
    stop: () => {
      const at = session.queue.indexOf(block);
      // Stop interrupts the running block on POSIX; a second Stop (or Stop on Windows) ends the session.
      if (at === 0) {
        if (block.hasSentInterrupt || process.platform === "win32") {
          stopSession(notePath, session);
          return;
        }
        block.hasSentInterrupt = true;
        void session.child.then((child) => signalGroup(child, "SIGINT"));
      }
      // A block that has not started yet is taken out of the queue.
      else if (at > 0) {
        session.queue.splice(at, 1);
        onEvent({ type: "exit", code: null, wasSkipped: true });
      }
    },
  };
}

export function hasSession(notePath: string): boolean {
  return sessions.has(notePath);
}

export function endSessionsWhere(shouldEnd: (notePath: string, idleMillis: number) => boolean): void {
  for (const [notePath, session] of sessions) {
    const isBusy = session.queue.length > 0;
    if (!isBusy && shouldEnd(notePath, Date.now() - session.lastUsed)) endSession(notePath);
  }
}

export function stopAllProcesses(): void {
  isShuttingDown = true;
  if (shellPathRetryTimer !== undefined) {
    window.clearTimeout(shellPathRetryTimer);
    shellPathRetryTimer = undefined;
  }
  shellPath = undefined;
  sessions.clear();
  for (const child of live) signalGroup(child, "SIGKILL");
  for (const folder of [...liveFolders]) removeFolderQuietly(folder);
}
