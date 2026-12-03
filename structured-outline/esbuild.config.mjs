import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { build } from "esbuild";

// Set OBSIDIAN_PLUGINS_DIR to the .obsidian/plugins folder of another vault.
const pluginsDir = process.env.OBSIDIAN_PLUGINS_DIR ?? join(homedir(), "Library/Mobile Documents/iCloud~md~obsidian/Documents/.obsidian/plugins");
const pluginDir = join(pluginsDir, "structured-outline");

await build({
  entryPoints: ["src/main.ts"],
  outfile: "main.js",
  bundle: true,
  format: "cjs",
  target: "es2022",
  minify: true,
  // Obsidian provides its own API module at runtime.
  external: ["obsidian"],
});

if (existsSync(pluginsDir)) {
  mkdirSync(pluginDir, { recursive: true });
  for (const file of ["main.js", "manifest.json", "styles.css"]) copyFileSync(file, join(pluginDir, file));
} else {
  console.log(`Built main.js. Not installed, because ${pluginsDir} does not exist.`);
}
