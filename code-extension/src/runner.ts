import type { ChildProcessWithoutNullStreams } from "child_process";
import sessionDriver from "./session_driver.py";

export type RunEvent =
  | { type: "stdout"; text: string }
  | { type: "stderr"; text: string }
  | { type: "image"; base64: string }
  // wasSkipped marks a block that never started, so whatever the note holds from its last run still stands.
  | { type: "exit"; code: number | null; wasSkipped?: boolean };

export interface RunHandle {
  stop(): void;
}

// {file} becomes the temporary file that holds the block, {python} the interpreter chosen for the note.
export const DEFAULT_COMMANDS: Record<string, string> = {
  python: "{python} -u {file}",
  javascript: "node {file}",
  typescript: "npx --yes tsx {file}",
  shellscript: "zsh {file}",
  cpp: "clang++ -std=c++23 {file} -o {file}.out && {file}.out",
};

const live = new Set<ChildProcessWithoutNullStreams>();

// Node modules load inside the functions that need them: a top-level import would run on a phone, where they do not exist.
function loadChildProcess(): typeof import("child_process") {
  return require("child_process") as typeof import("child_process");
}
let shellPath: Promise<string> | undefined;

// An app opened from the Dock gets a short PATH without Homebrew or nvm, so the login shell is asked for its own, once.
function loadShellPath(): Promise<string> {
  shellPath ??= new Promise((resolve) => {
    loadChildProcess().execFile("/bin/zsh", ["-lic", "echo __PATH__$PATH"], { timeout: 5000, killSignal: "SIGKILL" }, (error, stdout) => {
      const found = /__PATH__(.*)/.exec(stdout)?.[1];
      resolve(!error && found ? found : (process.env.PATH ?? "/usr/bin:/bin"));
    // An interactive zsh ignores SIGTERM, and a startup file that waits for input would hold every run, so it gets SIGKILL and no input.
    }).stdin?.end();
  });
  return shellPath;
}

function quoteForShell(text: string): string {
  return "'" + text.replace(/'/g, "'\\''") + "'";
}

// The negative pid addresses the whole process group, so a compiler or a program the block started stops too.
function signalGroup(child: ChildProcessWithoutNullStreams, signal: "SIGTERM" | "SIGKILL" | "SIGINT"): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // The process already exited.
  }
}

export function stopProcess(child: ChildProcessWithoutNullStreams): void {
  signalGroup(child, "SIGTERM");
  window.setTimeout(() => {
    if (live.has(child)) signalGroup(child, "SIGKILL");
  }, 2000);
}

// hasControlPipe opens a fourth pipe, which the terminal uses to send the pane's size.
// onClose gets a message in place of an exit code when the command could not start.
export async function startProcess(command: string, args: string[], cwd: string, onClose: (code: number | null, error?: string) => void, hasControlPipe = false): Promise<ChildProcessWithoutNullStreams> {
  const env = { ...process.env, PATH: await loadShellPath(), PYTHONIOENCODING: "utf-8", TERM: "xterm-256color" };
  // detached puts the child in its own process group, so one signal reaches it and everything it started.
  const child = loadChildProcess().spawn(command, args, { cwd, env, detached: true, stdio: hasControlPipe ? ["pipe", "pipe", "pipe", "pipe"] : "pipe" }) as ChildProcessWithoutNullStreams;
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
  return child;
}

export function canRun(commands: Record<string, string>, grammar: string | undefined): grammar is string {
  return grammar !== undefined && (commands[grammar] ?? "").trim() !== "";
}

// Runs one block from a temporary file in a fresh process.
export function runBlock(command: string, grammar: string, code: string, cwd: string, python: string, timeoutSeconds: number, onEvent: (event: RunEvent) => void): RunHandle {
  const fs = require("fs") as typeof import("fs");
  const path = require("path") as typeof import("path");
  const folder = fs.mkdtempSync(path.join((require("os") as typeof import("os")).tmpdir(), "code-extension-"));
  const extensions: Record<string, string> = { python: "py", javascript: "js", typescript: "ts", shellscript: "sh", cpp: "cpp", c: "c" };
  const file = path.join(folder, "main." + (extensions[grammar] ?? "txt"));
  fs.writeFileSync(file, code);
  const line = command.replaceAll("{file}", quoteForShell(file)).replaceAll("{python}", quoteForShell(python));
  let child: ChildProcessWithoutNullStreams | undefined;
  let isStopped = false;
  let timer = 0;
  void startProcess("/bin/zsh", ["-c", line], cwd, (exitCode, error) => {
    window.clearTimeout(timer);
    fs.rmSync(folder, { recursive: true, force: true });
    if (error) onEvent({ type: "stderr", text: error });
    onEvent({ type: "exit", code: exitCode });
  }).then((started) => {
    child = started;
    // Without this a block that reads input would wait until the time limit.
    started.stdin.end();
    started.stdout.on("data", (text) => onEvent({ type: "stdout", text }));
    started.stderr.on("data", (text) => onEvent({ type: "stderr", text }));
    if (isStopped) stopProcess(started);
    timer = window.setTimeout(() => {
      onEvent({ type: "stderr", text: `\nStopped after the ${timeoutSeconds} second limit.\n` });
      stopProcess(started);
    }, timeoutSeconds * 1000);
  });
  return {
    stop: () => {
      isStopped = true;
      if (child) stopProcess(child);
    },
  };
}

// Python sessions: one long-lived interpreter per note, so a later block sees an earlier block's variables.

interface QueuedBlock {
  code: string;
  onEvent: (event: RunEvent) => void;
  // A block is finished once the driver has reported its exit and the last of its output has arrived, in either order.
  exit?: RunEvent;
  isOutputDone?: boolean;
}

interface Session {
  python: string;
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

export function endSession(notePath: string): void {
  const session = sessions.get(notePath);
  if (!session) return;
  sessions.delete(notePath);
  void session.child.then(stopProcess);
}

function sendFirstBlock(session: Session): void {
  const first = session.queue[0];
  if (first) void session.child.then((child) => child.stdin.write(JSON.stringify({ code: first.code }) + "\n"));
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

function startSession(notePath: string, python: string, cwd: string): Session {
  const session: Session = {
    python,
    queue: [],
    lastUsed: Date.now(),
    child: startProcess(python, ["-u", "-c", sessionDriver], cwd, (_code, error) => {
      if (sessions.get(notePath) === session) sessions.delete(notePath);
      session.queue.splice(0).forEach((block, i) => {
        block.onEvent({ type: "stderr", text: error ?? "\nThe Python session ended, so its variables are lost.\n" });
        block.onEvent({ type: "exit", code: null, wasSkipped: i > 0 });
      });
    }),
  };
  void session.child.then((child) => {
    let tail = "";
    child.stdout.on("data", (chunk: string) => {
      // A chunk can end in the middle of a line, and the unfinished part waits for the next chunk.
      const lines = (tail + chunk).split("\n");
      tail = lines.pop() ?? "";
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
    // Text here bypassed the driver: a crash of the interpreter itself, or a program the block started. It
    // travels on its own pipe, so the driver ends each block with a \x1e character here, which arrives
    // after everything the block's programs wrote.
    child.stderr.on("data", (chunk: string) => {
      const texts = chunk.split("\x1e");
      texts.forEach((text, i) => {
        const first = session.queue[0];
        if (!first) return;
        if (text !== "") first.onEvent({ type: "stderr", text });
        if (i === texts.length - 1) return;
        first.isOutputDone = true;
        finishFirstBlock(session);
      });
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
      // Stop interrupts the running block, as Ctrl+C would, and keeps the session and its variables.
      if (at === 0) void session.child.then((child) => signalGroup(child, "SIGINT"));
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
  sessions.clear();
  for (const child of live) signalGroup(child, "SIGKILL");
}
