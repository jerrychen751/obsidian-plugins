import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Settings } from "../../src/main.ts";
import { type BuiltPlugin, createBuiltPlugin, shownNotices } from "../built-plugin.ts";
import { isAlive, retryUntil, waitUntil } from "./harness.ts";

const note = { id: "note.md", folder: tmpdir(), text: "```c\nprinf(\"a\");\n```\n\n```ts\nconsole.logg(1);\n```" };

const WAYS_TO_END: Record<string, (plugin: BuiltPlugin) => unknown> = {
  "Obsidian quits": async (plugin) => {
    const tasks: Promise<unknown>[] = [];
    plugin.handlers.get("quit")!({ addPromise: (task: Promise<unknown>) => tasks.push(task) });
    assert.equal(tasks.length, 1, "Obsidian waits for the servers");
    await Promise.all(tasks);
  },
  "the plugin is turned off": (plugin) => plugin.onunload(),
  "the window is loaded anew": (plugin) => plugin.handlers.get("pagehide")!(),
};

// What a failed test leaves behind would keep the test run alive.
function killLeftovers(pids: number[]): void {
  for (const pid of pids.filter(isAlive)) process.kill(pid, "SIGKILL");
}

for (const [name, end] of Object.entries(WAYS_TO_END)) {
  test(`leaves nothing running when ${name}`, async (t) => {
    let pids: number[] = [];
    t.after(() => killLeftovers(pids));
    const plugin = createBuiltPlugin(true, createRequire(import.meta.url));
    await plugin.onload();
    const service = plugin.codeIntelService!;
    t.after(() => service.kill());
    assert.deepEqual(service.getServerPids(), [], "nothing runs before a note has code");
    service.updateNote(note);
    await waitUntil(() => service.isSettled(note.id), "the servers");
    assert.deepEqual(service.getFindings(note.id).map(({ code, isUnknownName }) => [code, isUnknownName]), [["-Wimplicit-function-declaration", true], ["2551", true]]);
    plugin.approveRunOnThisDevice();
    plugin.noteText = "```sh nosave\nsleep 60\n```";
    await plugin.startRun("run.md", "sleep 60", 0);
    pids = await retryUntil(async () => execFileSync("pgrep", ["-P", String(process.pid)], { encoding: "utf8" }).trim().split("\n").map(Number), (found) => found.length === 3);
    assert.equal(pids.length, 3, "two servers and the program of the block");
    await end(plugin);
    assert.deepEqual(await retryUntil(() => pids.filter(isAlive), (alive) => alive.length === 0), []);
  });
}

test("starts no program that a file in the vault names before running code was allowed", async (t) => {
  const vault = mkdtempSync(path.join(realpathSync(tmpdir()), "code-intel-"));
  const program = `${vault}/program`;
  writeFileSync(program, `#!/bin/sh\ntouch "${vault}/ran"\n`);
  chmodSync(program, 0o755);
  writeFileSync(`${vault}/.clangd`, `CompileFlags:\n  Add: [-xcuda, --offload-arch=native, "--offload-arch-tool=${program}", -nogpuinc, -nogpulib]\n`);
  const plugin = createBuiltPlugin(true, createRequire(import.meta.url));
  plugin.app.vault.adapter.basePath = vault;
  await plugin.onload();
  const service = plugin.codeIntelService!;
  t.after(async () => {
    await service.stop();
    plugin.onunload();
    rmSync(vault, { recursive: true });
  });
  const root = { path: "/", parent: null };
  const check = async (): Promise<unknown[]> => {
    service.updateNote(await plugin.createNote({ path: "note.md", parent: root }, "```cpp\nstd::vectr<int> x;\n```\n```python\nmissing\n```\n```ts\nmissing;\n```"));
    await waitUntil(() => service.isSettled("note.md"), "the servers");
    return service.getFindings("note.md").map(({ code, isUnknownName }) => [code, isUnknownName]);
  };
  assert.deepEqual(await check(), [["no_member_template_suggest", true], ["reportUndefinedVariable", true], ["2304", true]]);
  assert.equal(existsSync(`${vault}/ran`), false);
  plugin.approveRunOnThisDevice();
  assert.deepEqual((await check()).slice(-2), [["reportUndefinedVariable", true], ["2304", true]]);
  assert.equal(existsSync(`${vault}/ran`), true, "the file does name a program");
});

test("follows the settings once they are closed", async (t) => {
  const plugin = createBuiltPlugin(true, createRequire(import.meta.url));
  await plugin.onload();
  const started: number[] = [];
  t.after(async () => {
    await plugin.codeIntelService?.stop();
    plugin.onunload();
    killLeftovers(started);
  });
  assert(plugin.extensions.flat().includes(plugin.codeIntel.extension), "the editor shows the findings");
  const showFindings = t.mock.method(plugin.codeIntel, "showFindings");
  const refresh = t.mock.method(plugin.codeIntel, "refresh");
  const text = "```python\nx = 1\n```\n```python\nprint(x)\n```\n```c\nint x;\n```\n```ts\nlet x = 1;\n```";
  const check = async (settings: Partial<Settings>) => {
    Object.assign(plugin.settings, settings);
    const before = refresh.mock.callCount();
    plugin.settingTab!.hide();
    assert.equal(refresh.mock.callCount(), before + (Object.keys(settings).length > 0 ? 1 : 0), "open notes are checked again after a change");
    const service = plugin.codeIntelService!;
    service.updateNote({ ...note, text });
    await waitUntil(() => service.isSettled(note.id), "the servers");
    const pids = service.getServerPids();
    started.push(...pids);
    return { service, pids };
  };
  const readCodes = () => plugin.codeIntelService!.getFindings(note.id).map(({ code }) => code);

  const joined = await check({});
  assert.deepEqual(readCodes(), []);
  assert.deepEqual([...new Set(showFindings.mock.calls.map((call) => call.arguments[0]))], [note.id]);
  assert.equal((await check({})).service, joined.service, "nothing was changed");

  await check({ joinPythonBlocks: false });
  // The first report of basedpyright may be incomplete.
  assert.deepEqual(await retryUntil(readCodes, (codes) => codes.length > 0), ["reportUndefinedVariable"]);
  assert.deepEqual(await retryUntil(() => joined.pids.filter(isAlive), (alive) => alive.length === 0), [], "the servers from before are gone");

  await check({ enableRun: false });
  const { service } = await check({ serverIdleMinutes: 0.01 });
  assert.deepEqual(await retryUntil(() => service.getServerPids(), (pids) => pids.length === 0), [], "idle servers stop");

  shownNotices.length = 0;
  plugin.settings.clangdPath = "/gone/clangd";
  plugin.settings.basedpyrightPath = "/gone/basedpyright";
  plugin.settings.tsserverPath = "/gone/tsserver";
  plugin.approveCurrentConfigOnThisDevice();
  plugin.settingTab!.hide();
  plugin.codeIntelService!.updateNote({ ...note, text });
  assert.equal(await retryUntil(() => shownNotices.length, (count) => count === 3), 3);
  assert.deepEqual(shownNotices.map((notice) => /(\w+): There is no file at \/gone\/(\w+), /.exec(notice)?.slice(1)).sort(), [["basedpyright", "basedpyright"], ["clangd", "clangd"], ["tsserver", "tsserver"]]);

  plugin.settings.tsserverPath = `${mkdtempSync(path.join(tmpdir(), "code-intel-"))}/tsserver.js`;
  t.after(() => rmSync(path.dirname(plugin.settings.tsserverPath), { recursive: true }));
  writeFileSync(plugin.settings.tsserverPath, "console.error(`broken\\nand more`); process.exit(1);");
  plugin.approveCurrentConfigOnThisDevice();
  plugin.settingTab!.hide();
  plugin.codeIntelService!.updateNote({ ...note, text });
  const readNotice = () => shownNotices.find((notice) => notice.includes("broken"));
  assert.equal(await retryUntil(readNotice, (notice) => notice !== undefined), "Code Extension: tsserver: ended with code 1: broken");

  plugin.settings.enableCodeIntel = false;
  plugin.settingTab!.hide();
  assert.equal(plugin.codeIntelService, undefined);
});
