import assert from "node:assert/strict";
import { closeSync, existsSync, openSync, readdirSync, readSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

interface AsarNode {
  offset?: string;
  size?: number;
  files?: Record<string, AsarNode>;
}

export function readObsidianStyles(asarPath?: string): string {
  return readObsidianAsarFile("app.css", asarPath);
}

// Obsidian bundles its assets in an Electron ASAR archive: 16-byte pickle header, JSON index, then payloads.
function readObsidianAsarFile(entryPath: string, asarPath = findObsidianAsar()): string {
  const file = openSync(asarPath, "r");
  try {
    const sizes = readRange(file, 16, 0);
    const header = JSON.parse(readRange(file, sizes.readUInt32LE(12), 16).toString("utf8")) as AsarNode;
    let node: AsarNode | undefined = header;
    for (const part of entryPath.split("/").filter(Boolean)) {
      node = node?.files?.[part];
    }
    assert(node?.offset !== undefined && node.size !== undefined, `ASAR entry exists: ${entryPath}`);
    return readRange(file, node.size, 8 + sizes.readUInt32LE(4) + Number(node.offset)).toString("utf8");
  } finally {
    closeSync(file);
  }
}

function getObsidianAsarDirs(): string[] {
  const home = homedir();
  if (process.platform === "darwin") {
    return [
      path.join(home, "Library", "Application Support", "obsidian"),
      "/Applications/Obsidian.app/Contents/Resources",
    ];
  }
  if (process.platform === "win32") {
    return [
      ...(process.env.APPDATA ? [path.join(process.env.APPDATA, "obsidian")] : []),
      ...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, "Obsidian", "resources")] : []),
    ];
  }
  return [
    ...(process.env.XDG_CONFIG_HOME ? [path.join(process.env.XDG_CONFIG_HOME, "obsidian")] : []),
    path.join(home, ".config", "obsidian"),
    path.join(home, ".var", "app", "md.obsidian.Obsidian", "config", "obsidian"),
    "/usr/lib/obsidian",
    "/opt/Obsidian/resources",
  ];
}

function findObsidianAsar(): string {
  if (process.env.OBSIDIAN_ASAR) return process.env.OBSIDIAN_ASAR;
  for (const folder of getObsidianAsarDirs()) {
    if (!existsSync(folder)) continue;
    const entries = readdirSync(folder);
    const [versioned] = entries
      .filter((name) => /^obsidian-[\d.]+\.asar$/.test(name))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    if (versioned) return path.join(folder, versioned);
    if (entries.includes("obsidian.asar")) return path.join(folder, "obsidian.asar");
  }
  throw new Error("Could not find Obsidian's ASAR archive. Install Obsidian or set OBSIDIAN_ASAR to its obsidian-*.asar file.");
}

function readRange(file: number, length: number, from: number): Buffer {
  const buffer = Buffer.alloc(length);
  assert.equal(readSync(file, buffer, 0, length, from), length, "read full ASAR range");
  return buffer;
}

interface PlaywrightModule {
  chromium: {
    launch: (options?: Record<string, unknown>) => Promise<any>;
  };
}

export async function loadPlaywright(): Promise<PlaywrightModule> {
  if (process.env.PLAYWRIGHT_CORE) {
    const mjs = path.join(process.env.PLAYWRIGHT_CORE, "index.mjs");
    const entry = existsSync(mjs) ? mjs : path.join(process.env.PLAYWRIGHT_CORE, "index.js");
    return (await import(pathToFileURL(entry).href)) as PlaywrightModule;
  }
  try {
    const pkg = "playwright-core";
    return (await import(pkg)) as PlaywrightModule;
  } catch (error) {
    throw new Error(`Could not load playwright-core. Install it or set PLAYWRIGHT_CORE to its package directory. (${String(error)})`);
  }
}

export function createObsidianLeafHtml(
  panes: { id: string; width: string }[],
  theme: "light" | "dark" = "light",
  platformClass: string = process.platform === "win32" ? "mod-win" : process.platform === "linux" ? "mod-linux" : "mod-macos",
): string {
  const leaves = panes
    .map(
      ({ id, width }) =>
        `<div class="workspace-leaf" style="width:${width};height:100%"><div class="workspace-leaf-content" data-type="markdown" style="height:100%"><div class="markdown-source-view cm-s-obsidian mod-cm6 is-live-preview" id="${id}" style="height:100%"></div></div></div>`,
    )
    .join("");
  return `<!doctype html><body class="theme-${theme} ${platformClass}"><div style="display:flex;height:100%">${leaves}</div></body>`;
}
