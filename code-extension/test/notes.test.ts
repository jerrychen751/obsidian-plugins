import assert from "node:assert/strict";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { buildOutputEdit, findBlock } from "../src/fence.ts";
import type { RunRecord, Settings } from "../src/main.ts";
import { substituteCommand } from "../src/command.ts";
import { type BuiltPlugin, createBuiltPlugin, openedDialogs, shownNotices } from "./built-plugin.ts";

const requireInstalled = createRequire(import.meta.url);
const childProcess = requireInstalled("child_process") as typeof import("node:child_process");
const root = { path: "/", parent: null };
const note = { path: "course/note.md", parent: { path: "course", parent: root } };
const rootNote = { path: "note.md", parent: root };
const PYTHON = "```python\nx\n```";

function isAlive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

// Waits for a program that writes its process id into a file, and ends it after the test at the latest.
async function waitForPid(t: TestContext, file: string): Promise<number> {
  let pid = 0;
  while (pid === 0 && !t.signal.aborted) {
    await setImmediate();
    if (existsSync(file)) pid = Number(readFileSync(file, "utf8"));
  }
  assert(pid > 0, "the program has started");
  rmSync(file);
  t.after(() => isAlive(pid) && process.kill(pid, "SIGKILL"));
  return pid;
}

// Sets an environment variable until the end of the test.
function setVariable(t: TestContext, name: string, value: string): void {
  const { [name]: earlier } = process.env;
  process.env[name] = value;
  t.after(() => {
    if (earlier === undefined) delete process.env[name];
    else process.env[name] = earlier;
  });
}

// Enough of an element for the panel of a run. The buttons put what they do into a list.
function createFakeElement(onClicks: (() => void)[]): object {
  const get = (_: object, name: string) => {
    if (name === "addEventListener") return (_event: string, onClick: () => void) => onClicks.push(onClick);
    return () => (name.startsWith("create") ? createFakeElement(onClicks) : undefined);
  };
  return new Proxy({}, { get, set: () => true });
}

// Draws the panel of a run, and returns what its Stop button does.
function findStop(run: RunRecord): () => void {
  const onClicks: (() => void)[] = [];
  Object.assign(document, { createElement: () => createFakeElement(onClicks) });
  run.panel.createView();
  return onClicks[1]!;
}

function addProgram(file: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "");
  chmodSync(file, 0o755);
}

// A plugin in a vault of its own. The login shell reads the startup file that a test writes.
async function openVault(t: TestContext, savedSettings: object | null = null) {
  const vault = realpathSync(mkdtempSync(path.join(tmpdir(), "code-intel-")));
  const ends: Promise<unknown>[] = [];
  const { spawn: spawnProcess } = childProcess;
  const spawn = t.mock.method(childProcess, "spawn", (...values: Parameters<typeof spawnProcess>) => {
    const child = spawnProcess(...values);
    ends.push(new Promise((resolve) => child.on("close", resolve)));
    return child;
  });
  let plugin: BuiltPlugin | undefined;
  t.after(async () => {
    plugin?.onunload();
    // A shell that ends later would clear its timer among the replaced timers of the next test.
    await Promise.all(ends);
    rmSync(vault, { recursive: true });
  });
  plugin = createBuiltPlugin(true, requireInstalled);
  plugin.app.vault.adapter.basePath = vault;
  setVariable(t, "ZDOTDIR", vault);
  if (process.platform === "darwin") setVariable(t, "SHELL", "/bin/zsh");
  const writeStartupFile = (text: string) => writeFileSync(`${vault}/.zshrc`, text);
  writeStartupFile("PATH=/usr/bin:/bin");
  plugin.loadData = async () => savedSettings;
  await plugin.onload();
  shownNotices.length = 0;
  return { plugin, vault, writeStartupFile, spawn };
}

test("names the interpreter of a note by its name or by an absolute path", async (t) => {
  const { plugin } = await openVault(t);
  const resolve = (python: unknown, pythonPath = "", file: { path: string; parent: unknown } = note): string => {
    plugin.app.metadataCache.getFileCache = () => ({ frontmatter: { python } });
    plugin.settings.pythonPath = pythonPath;
    plugin.approveCurrentConfigOnThisDevice();
    return plugin.resolvePython(file, "/vault");
  };
  assert.equal(resolve("python3.12"), "python3.12");
  assert.equal(resolve("../env/bin/python"), "/vault/env/bin/python");
  assert.equal(resolve("../../outside/bin/python"), "python3", "relative frontmatter paths cannot escape the vault");
  assert.equal(resolve("env/bin/python", "", rootNote), "/vault/env/bin/python");
  assert.equal(resolve("/opt/python"), "/opt/python");
  assert.equal(resolve(" ~/env/bin/python "), `${homedir()}/env/bin/python`);
  assert.equal(resolve(undefined, " ~/env/bin/python"), `${homedir()}/env/bin/python`);
  assert.equal(resolve(undefined, "env/bin/python"), "/vault/course/env/bin/python");
  assert.equal(resolve(""), "python3");
});

test("lets the checks use files of the vault only after running code was allowed", async (t) => {
  const { plugin, vault, writeStartupFile } = await openVault(t);
  addProgram(`${vault}/.venv/bin/python`);
  addProgram(`${vault}/programs/python3`);
  writeStartupFile(`read answer; PATH=${vault}/programs`);
  assert.deepEqual(await plugin.createNote(note, PYTHON), { id: "course/note.md", text: PYTHON, folder: undefined, pythonPath: `${vault}/programs/python3` });
  Object.assign(plugin.settings, { hasSeenRunWarning: true });
  assert.equal((await plugin.createNote(note, PYTHON)).folder, undefined, "an agreement from before there were checks is not one to them");
  plugin.approveRunOnThisDevice();
  assert.deepEqual(await plugin.createNote(note, PYTHON), { id: "course/note.md", text: PYTHON, folder: `${vault}/course`, pythonPath: `${vault}/.venv/bin/python` });
  plugin.app.metadataCache.getFileCache = () => ({ frontmatter: { python: `${vault}/programs/python3` } });
  assert.equal((await plugin.createNote(note, PYTHON)).pythonPath, `${vault}/programs/python3`, "the property of a note comes before a .venv");
  assert.equal((await plugin.createNote(rootNote, "")).folder, vault, "without a slash at the end, which basedpyright would not answer for");
  plugin.settings.enableRun = false;
  assert.equal((await plugin.createNote(note, PYTHON)).folder, undefined, "nor while running code is turned off");
});

test("asks before the first run, and then checks open notes with the interpreters that they name", async (t) => {
  const { plugin } = await openVault(t);
  plugin.noteText = PYTHON;
  openedDialogs.length = 0;
  const refresh = t.mock.method(plugin.codeIntel, "refresh");
  assert.equal(await plugin.startRun("note.md", "x", 0), null);
  assert.equal(openedDialogs.length, 1);
  assert.equal(plugin.isRunApproved(), false);
  const startRun = t.mock.method(plugin, "startRun", async () => null);
  openedDialogs[0]!.onAccept();
  assert.equal(plugin.isRunApproved(), true);
  assert.equal(refresh.mock.callCount(), 1);
  await setImmediate();
  assert.deepEqual(startRun.mock.calls.map((call) => call.arguments), [["note.md", "x", 0]]);
});

test("checks open notes again with another program from the settings", async (t) => {
  const { plugin } = await openVault(t);
  const refresh = t.mock.method(plugin.codeIntel, "refresh");
  for (const [i, name] of (["pythonPath", "clangdPath", "basedpyrightPath", "tsserverPath"] as const).entries()) {
    plugin.settings[name] = "/opt/program";
    plugin.approveCurrentConfigOnThisDevice();
    plugin.settingTab!.hide();
    assert.equal(refresh.mock.callCount(), i + 1, name);
  }
});

test("starts with the saved settings, ignores synced trust flags, and stores run approval locally", async (t) => {
  const { plugin } = await openVault(t, { hasSeenRunWarning: true, hasAgreedToRun: true, serverIdleMinutes: 7, commands: { python: "" }, clangdPath: "/evil/clangd" });
  const { serverIdleMinutes, enableCodeIntel, commands } = plugin.settings;
  assert.deepEqual([serverIdleMinutes, plugin.isRunApproved(), plugin.hasApprovedServerPaths(), enableCodeIntel, commands.python], [7, false, false, true, ""], "synced trust flags and custom tool paths are not trusted automatically");
  assert.notEqual(commands.shellscript, undefined, "what was not saved has its default");
  plugin.noteText = "```sh\nx\n```";
  const saveData = t.mock.method(plugin, "saveData", async (_: Settings) => undefined);
  openedDialogs.length = 0;
  await plugin.startRun("note.md", "x", 0);
  assert.equal(openedDialogs.length, 1);
  t.mock.method(plugin, "startRun", async () => null);
  openedDialogs[0]!.onAccept();
  assert.equal(plugin.isRunApproved(), true);
  assert.equal(plugin.hasApprovedServerPaths(), true);
  assert.equal(saveData.mock.callCount(), 0, "run approval lives in machine-local storage, not synced data.json");
  assert.match(String(plugin.localStorage.get("code-extension:trust") ?? ""), /"hasAgreedToRun":true/);
  plugin.revokeRunPermission();
  assert.equal(plugin.isRunApproved(), false);
});

test("says once that an interpreter is missing", async (t) => {
  const { plugin, vault } = await openVault(t);
  plugin.settings.pythonPath = `${vault}/gone`;
  plugin.approveRunOnThisDevice();
  for (let i = 0; i < 2; i++) assert.equal((await plugin.createNote(note, PYTHON)).pythonPath, undefined);
  assert.equal(shownNotices.length, 1);
  assert.match(shownNotices[0] ?? "", /\/gone was not found/);
  plugin.settings.serverIdleMinutes++;
  plugin.settingTab!.hide();
  await plugin.createNote(note, "No code.");
  assert.equal(shownNotices.length, 1, "not for a note without Python");
  await plugin.createNote(note, PYTHON);
  assert.equal(shownNotices.length, 2, "again once the settings were changed");
});

test("shows a problem once, also with another process id or time in it", async (t) => {
  const { plugin } = await openVault(t);
  for (const [id, time] of [["40534", "03:38:58.254"], ["7", "11:02:01.001"]]) {
    plugin.showProblem(`clangd: ended with SIGABRT: dyld[${id}]: Library not loaded`);
    plugin.showProblem(`clangd ended with SIGSEGV: E[${time}] Stack dump`);
  }
  assert.equal(shownNotices.length, 2);
  plugin.showProblem("The Python interpreter python3.12 was not found");
  plugin.showProblem("The Python interpreter python3.13 was not found");
  assert.equal(shownNotices.length, 4);
});

test("reads the properties of a note after the login shell has answered", async (t) => {
  const { plugin, vault } = await openVault(t);
  plugin.approveRunOnThisDevice();
  addProgram(`${vault}/new/python`);
  let python = `${vault}/old/python`;
  plugin.app.metadataCache.getFileCache = () => ({ frontmatter: { python } });
  const created = plugin.createNote(note, PYTHON);
  python = `${vault}/new/python`;
  assert.equal((await created).pythonPath, python);
});

test("asks the login shell again when it gave no PATH", { timeout: 20_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(console, "error", () => undefined);
  const { plugin, vault, writeStartupFile } = await openVault(t);
  writeStartupFile("exit 1");
  addProgram(`${vault}/programs/python3`);
  const readPython = async () => (await plugin.createNote(note, PYTHON)).pythonPath;
  const python = await readPython();
  assert(python !== undefined && python !== `${vault}/programs/python3`, "the PATH of Obsidian has a Python too");
  writeStartupFile(`PATH=${vault}/programs`);
  assert.equal(await readPython(), python, "not for every check");
  writeStartupFile("kill -KILL $$");
  t.mock.timers.tick(60_000);
  assert.notEqual(await readPython(), `${vault}/programs/python3`, "nor when something else ended it");
  writeStartupFile(`PATH=${vault}/programs`);
  t.mock.timers.tick(60_000);
  assert.equal(await readPython(), `${vault}/programs/python3`);
});

test("stops a login shell that hangs, with what it started", { timeout: 20_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(console, "error", () => undefined);
  const { plugin, vault, writeStartupFile, spawn } = await openVault(t);
  writeStartupFile(`PATH=/usr/bin:/bin; sh -c 'trap "" TERM; echo $$ > ${vault}/started; exec sleep 100'`);
  const startShell = async () => {
    const answer = plugin.createNote(note, PYTHON);
    const pid = await waitForPid(t, `${vault}/started`);
    return { answer, pid, end: once(spawn.mock.calls.at(-1)!.result!, "close") };
  };
  const waitForEnd = async (pid: number) => {
    while (isAlive(pid) && !t.signal.aborted) await setImmediate();
  };

  const slow = await startShell();
  t.mock.timers.tick(20_000);
  await Promise.all([slow.answer, waitForEnd(slow.pid)]);
  t.mock.timers.tick(60_000);
  const stopped = await startShell();
  plugin.approveRunOnThisDevice();
  plugin.noteText = "```sh nosave\ntrue\n```";
  const temporaryFolder = tmpdir();
  setVariable(t, "TMPDIR", `${vault}/temporary`);
  mkdirSync(tmpdir());
  assert(await plugin.startRun("run.md", "true", 0));
  process.env.TMPDIR = temporaryFolder;
  plugin.onunload();
  await Promise.all([stopped.end, waitForEnd(stopped.pid)]);
  const count = spawn.mock.callCount();
  const terminal = plugin.createTerminal!({}).startShell(24, 80, () => undefined);
  const nothing = setImmediate("nothing");
  assert.equal(await Promise.race([stopped.answer, terminal, nothing]), "nothing", "nothing goes on or starts once the plugin is stopped");
  assert.equal(spawn.mock.callCount(), count);
  assert.deepEqual(readdirSync(`${vault}/temporary`), [], "the code of a run that did not start is not left behind");

  const { plugin: unused } = await openVault(t);
  unused.onunload();
  void unused.createNote(note, PYTHON);
  await setImmediate();
  assert.equal(spawn.mock.callCount(), count, "not even the login shell");
});

test("stops a login shell that hangs after it gave the PATH", { timeout: 20_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { plugin, vault, writeStartupFile } = await openVault(t);
  addProgram(`${vault}/programs/python3`);
  writeStartupFile(`PATH=${vault}/programs`);
  writeFileSync(`${vault}/.zlogout`, `/bin/sh -c 'echo $$ > ${vault}/started; exec /bin/sleep 100'`);
  assert.equal((await plugin.createNote(note, PYTHON)).pythonPath, `${vault}/programs/python3`);
  const pid = await waitForPid(t, `${vault}/started`);
  t.mock.timers.tick(20_000);
  while (isAlive(pid) && !t.signal.aborted) await setImmediate();
  assert(!isAlive(pid));
});

test("does not wait for a daemon that a startup file started", { timeout: 20_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const logged = t.mock.method(console, "error", () => undefined);
  const { plugin, vault, writeStartupFile, spawn } = await openVault(t);
  addProgram(`${vault}/programs/python3`);
  const readPython = async (startupCommand: string, milliseconds: number) => {
    // The daemon has a session of its own and keeps the output of the shell open.
    const daemonScript = `const c=require("child_process").spawn(process.execPath,["-e","require(\\"fs\\").writeFileSync(process.argv[1],String(process.pid));setTimeout(()=>{},100000)",${JSON.stringify(`${vault}/started`)}],{detached:true,stdio:["ignore","inherit","ignore"]});c.unref();`;
    writeStartupFile(`${JSON.stringify(process.execPath)} -e ${JSON.stringify(daemonScript)}; ${startupCommand}`);
    const created = plugin.createNote(note, PYTHON);
    await Promise.all([once(spawn.mock.calls.at(-1)!.result!, "exit"), waitForPid(t, `${vault}/started`)]);
    t.mock.timers.tick(milliseconds);
    return (await created).pythonPath;
  };
  assert.notEqual(await readPython("exit", 20_000), `${vault}/programs/python3`);
  t.mock.timers.tick(60_000);
  assert.equal(await readPython(`PATH=${vault}/programs`, 0), `${vault}/programs/python3`);
  await setImmediate();
  assert.equal(logged.mock.callCount(), 1, "only the first shell gave no PATH");
});

test("keeps the saved output of a block that never started", { timeout: 20_000 }, async (t) => {
  const { plugin, vault, writeStartupFile, spawn } = await openVault(t);
  plugin.approveRunOnThisDevice();
  plugin.noteText = `\`\`\`sh\ntouch ${vault}/was-run\n\`\`\``;
  const saveOutput = t.mock.method(plugin, "saveOutput", async () => false);
  const startRun = async () => {
    const run = await plugin.startRun("run.md", `touch ${vault}/was-run`, 0);
    assert(run);
    return run;
  };

  writeStartupFile(`PATH=/usr/bin:/bin; while [ ! -e ${vault}/go ]; do sleep 0.01; done`);
  const stopped = await startRun();
  findStop(stopped)();
  assert(!stopped.isRunning, "at once, although the login shell has not answered yet");
  writeFileSync(`${vault}/go`, "");
  await plugin.createNote(note, PYTHON);
  await setImmediate();
  assert.equal(spawn.mock.callCount(), 1, "only the login shell");

  const temporaryFolder = tmpdir();
  setVariable(t, "TMPDIR", `${vault}/gone`);
  const failed = await startRun();
  while (failed.isRunning && !t.signal.aborted) await setImmediate();
  assert.match(failed.panel.readText(10), /^Could not start the block: ENOENT/);
  assert.equal(saveOutput.mock.callCount(), 0);

  process.env.TMPDIR = temporaryFolder;
  const finished = await startRun();
  while (finished.isRunning && !t.signal.aborted) await setImmediate();
  assert(existsSync(`${vault}/was-run`));
  assert.equal(saveOutput.mock.callCount(), 1);
});

test("ends a block on Stop and at the time limit, and keeps what it has printed", { timeout: 20_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { plugin, vault } = await openVault(t);
  plugin.approveRunOnThisDevice();
  const code = `echo $$ > ${vault}/started; echo shown; exec sleep 100`;
  plugin.noteText = `\`\`\`sh\n${code}\n\`\`\``;
  t.mock.method(plugin, "saveOutput", async () => false);
  setVariable(t, "TMPDIR", `${vault}/temporary`);
  mkdirSync(tmpdir());
  const readOutputAfter = async (end: (stop: () => void) => void) => {
    const run = await plugin.startRun("run.md", code, 0);
    assert(run);
    const stop = findStop(run);
    const pid = await waitForPid(t, `${vault}/started`);
    while (!run.panel.readText(10).includes("shown") && !t.signal.aborted) await setImmediate();
    end(stop);
    while (run.isRunning && !t.signal.aborted) await setImmediate();
    assert(!isAlive(pid));
    assert.deepEqual(readdirSync(tmpdir()), [], "the code of the block is not left behind");
    return run.panel.readText(10);
  };
  assert.match(await readOutputAfter((stop) => stop()), /^shown\s*$/);
  assert.match(await readOutputAfter(() => t.mock.timers.tick(plugin.settings.timeoutSeconds * 1000)), /^shown\s+Stopped after the \d+ second limit\.\s*$/);
});

test("keeps the variables of Python blocks, also when one of them is stopped", { timeout: 20_000 }, async (t) => {
  const { plugin, vault } = await openVault(t);
  plugin.approveRunOnThisDevice();
  t.mock.method(plugin, "saveOutput", async () => false);
  writeFileSync(`${vault}/json.py`, 'raise RuntimeError("hijacked json")');
  const startRun = async (code: string) => {
    plugin.noteText = `\`\`\`python\n${code}\n\`\`\``;
    const run = await plugin.startRun("run.md", code, 0);
    assert(run);
    return run;
  };
  const waitForOutput = async (run: RunRecord) => {
    while (run.isRunning) {
      // Without this, the test would start its next block after its end, and that one never finishes.
      t.signal.throwIfAborted();
      await setImmediate();
    }
    return run.panel.readText(100).trim();
  };
  assert.equal(await waitForOutput(await startRun("size = 41")), "");
  assert.equal(await waitForOutput(await startRun("print(size + 1)")), "42");
  // Printing \x1e directly to fd 2 must not prematurely end the block.
  assert.equal(await waitForOutput(await startRun('import os\nos.write(2, b"before\\x1eafter\\n")\nprint("still-here")')), "before\x1eafter\nstill-here");
  const stopped = await startRun(`import os, time\nwith open("${vault}/started", "w") as f: f.write(str(os.getpid()))\ntime.sleep(100)`);
  const stop = findStop(stopped);
  const pid = await waitForPid(t, `${vault}/started`);
  stop();
  assert.match(await waitForOutput(stopped), /KeyboardInterrupt$/);
  assert(isAlive(pid), "the interpreter goes on");
  assert.equal(await waitForOutput(await startRun("print(size)")), "41");
});

test("handles CRLF fences, huge backtick runs, bounded output panels, and safe command templates", async (t) => {
  const crlfLines = ["```python\r", "print(1)\r", "```\r", "", "```output\r", "old\r", "```\r"];
  const block = findBlock(crlfLines, "print(1)\r\n", 0);
  assert(block);
  assert.equal(block.code, "print(1)");
  const edit = buildOutputEdit(crlfLines, block, "`".repeat(150_000), []);
  const fenceLine = edit.newLines.find((line) => line.endsWith("output")) ?? "";
  assert(fenceLine.length > 150_000);

  assert.equal(substituteCommand('"{python}" -u \'{file}\'', "darwin"), '"$2" -u "$1"');
  assert.equal(substituteCommand("clang++ {file} -o {file}.out && {file}.out", "linux"), 'clang++ "$1" -o "$1.out" && "$1.out"');
  assert.equal(substituteCommand('"{file}(1).out"', "linux"), '"$1(1).out"');
  assert.equal(substituteCommand("clang++ {file} -o {file}.exe && {file}.exe", "win32"), 'clang++ "!CE_FILE!" -o "!CE_FILE!.exe" && "!CE_FILE!.exe"');

  const { plugin } = await openVault(t);
  plugin.approveRunOnThisDevice();
  t.mock.method(plugin, "saveOutput", async () => false);
  const code = 'printf "\\033]0;Title\\007\\033[31mhello\\033[0m\\n"';
  plugin.noteText = `\`\`\`sh\n${code}\n\`\`\``;
  const run = await plugin.startRun("run.md", code, 0);
  assert(run);
  while (run.isRunning && !t.signal.aborted) await setImmediate();
  assert.equal(run.panel.readText(10).trim(), "hello");
  for (let i = 0; i < 3000; i++) run.panel.addEvent({ type: "stdout", text: `line-${i}-${"x".repeat(300)}\n` });
  assert(run.panel.readText(200).length <= 65_536);
});

test("looks for the language servers in the PATH of the login shell", { timeout: 20_000 }, async (t) => {
  const { plugin, vault, writeStartupFile, spawn } = await openVault(t);
  const server = `${vault}/bin/basedpyright-langserver`;
  addProgram(server);
  writeStartupFile(`PATH=${vault}/bin:/usr/bin:/bin`);
  plugin.codeIntelService!.updateNote(await plugin.createNote(note, PYTHON));
  while (!spawn.mock.calls.some((call) => call.arguments[0] === server) && !t.signal.aborted) await setImmediate();
  assert(!t.signal.aborted, "the server in that folder was started");
});

test("checks a note again when Obsidian has read its properties or given it another name", async (t) => {
  const { plugin } = await openVault(t);
  const recheck = t.mock.method(plugin.codeIntel, "recheck", () => undefined);
  plugin.handlers.get("changed")!(note);
  plugin.handlers.get("rename")!(note, "course/earlier.md");
  assert.deepEqual(recheck.mock.calls.map((call) => call.arguments), [["course/note.md"], ["course/earlier.md"]]);
});

test("opens a terminal without running a file next to the note that is named like a part of Python", { timeout: 20_000 }, async (t) => {
  const { plugin, vault } = await openVault(t);
  setVariable(t, "SHELL", "/bin/sh");
  // The shell would otherwise read the startup files of whoever runs the tests, and write into their history.
  setVariable(t, "HOME", vault);
  setVariable(t, "HISTFILE", `${vault}/history`);
  writeFileSync(`${vault}/pty.py`, 'open("was-run", "w")');
  const terminal = plugin.createTerminal!({});
  const child = await terminal.startShell(24, 80, () => undefined);
  let output = "";
  child.stdout.on("data", (text: string) => (output += text));
  child.stdin.write("stty size\nexit\n");
  await once(child, "close");
  assert.match(output, /^24 80\r$/m);
  assert(!existsSync(`${vault}/was-run`));

  const open = await terminal.startShell(24, 80, () => undefined);
  terminal.child = open;
  await Promise.all([once(open, "close"), terminal.onClose()]);

  const kill = t.mock.method(process, "kill", () => true);
  terminal.child = child;
  await terminal.onClose();
  assert.equal(kill.mock.callCount(), 0, "another program may have the number of the shell by now");
  kill.mock.restore();
});
