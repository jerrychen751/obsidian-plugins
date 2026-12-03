import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// main.js is written by hand, so there is no build step: installing is a copy into the vault.
// Set OBSIDIAN_PLUGINS_DIR to the .obsidian/plugins folder of another vault.
const pluginsDir = process.env.OBSIDIAN_PLUGINS_DIR ?? join(homedir(), "Library/Mobile Documents/iCloud~md~obsidian/Documents/.obsidian/plugins");
const pluginDir = join(pluginsDir, "workspace-scroll-memory");
if (existsSync(pluginsDir)) {
  mkdirSync(pluginDir, { recursive: true });
  for (const file of ["main.js", "manifest.json"]) copyFileSync(file, join(pluginDir, file));
} else {
  console.log(`Not installed, because ${pluginsDir} does not exist.`);
}
