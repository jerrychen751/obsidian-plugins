import assert from "node:assert/strict";
import { closeSync, openSync, readdirSync, readSync } from "node:fs";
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

function findObsidianAsar(): string {
  if (process.env.OBSIDIAN_ASAR) return process.env.OBSIDIAN_ASAR;
  const folder = path.join(homedir(), "Library/Application Support/obsidian");
  const [archive] = readdirSync(folder)
    .filter((name) => /^obsidian-[\d.]+\.asar$/.test(name))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  assert(archive, "Obsidian is installed");
  return path.join(folder, archive);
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
  const target = process.env.PLAYWRIGHT_CORE
    ? pathToFileURL(path.join(process.env.PLAYWRIGHT_CORE, "index.mjs")).href
    : "playwright-core";
  return (await import(target)) as PlaywrightModule;
}

export function createObsidianLeafHtml(panes: { id: string; width: string }[], theme: "light" | "dark" = "light"): string {
  const leaves = panes
    .map(
      ({ id, width }) =>
        `<div class="workspace-leaf" style="width:${width};height:100%"><div class="workspace-leaf-content" data-type="markdown" style="height:100%"><div class="markdown-source-view cm-s-obsidian mod-cm6 is-live-preview" id="${id}" style="height:100%"></div></div></div>`,
    )
    .join("");
  return `<!doctype html><body class="theme-${theme} mod-macos"><div style="display:flex;height:100%">${leaves}</div></body>`;
}
