import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { build } from "esbuild";

// Set OBSIDIAN_PLUGINS_DIR to the .obsidian/plugins folder of another vault.
const pluginsDir = process.env.OBSIDIAN_PLUGINS_DIR ?? join(homedir(), "Library/Mobile Documents/iCloud~md~obsidian/Documents/.obsidian/plugins");
const pluginDir = join(pluginsDir, "code-extension");
// The tests name a file of their own to build, which is not installed.
const testFile = process.argv[2];

await build({
  entryPoints: ["src/main.ts"],
  outfile: testFile ?? "main.js",
  bundle: true,
  format: "cjs",
  target: "es2022",
  minify: true,
  // The Python session driver is sent to python -c as text.
  loader: { ".py": "text" },
  // Obsidian provides these at runtime; bundling a second copy of CodeMirror breaks editor extensions.
  external: ["obsidian", "electron", "@codemirror/*", "@lezer/*", "child_process", "fs", "os", "path"],
});

if (testFile === undefined && existsSync(pluginsDir)) {
  mkdirSync(pluginDir, { recursive: true });
  for (const file of ["main.js", "manifest.json"]) copyFileSync(file, join(pluginDir, file));
  // Obsidian loads one style sheet per plugin, so the terminal's own styles are appended to ours.
  writeFileSync(join(pluginDir, "styles.css"), readFileSync("styles.css", "utf8") + "\n" + readFileSync("node_modules/@xterm/xterm/css/xterm.css", "utf8"));
} else if (testFile === undefined) {
  console.log(`Built main.js. Not installed, because ${pluginsDir} does not exist.`);
}
