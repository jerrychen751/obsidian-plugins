import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

// Set OBSIDIAN_PLUGINS_DIR to a vault's .obsidian/plugins folder to copy the built plugin after bundling.
const pluginsDir = process.env.OBSIDIAN_PLUGINS_DIR?.trim() || undefined;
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

if (testFile === undefined) {
  // Obsidian loads one style sheet per plugin, so the terminal's own styles are always appended to ours.
  const combinedCss = readFileSync("src/styles.css", "utf8") + "\n" + readFileSync("node_modules/@xterm/xterm/css/xterm.css", "utf8");
  writeFileSync("styles.css", combinedCss);

  if (pluginsDir !== undefined && existsSync(pluginsDir)) {
    const pluginDir = join(pluginsDir, "code-extension");
    mkdirSync(pluginDir, { recursive: true });
    for (const file of ["main.js", "manifest.json", "styles.css"]) copyFileSync(file, join(pluginDir, file));
  } else if (pluginsDir !== undefined) {
    console.log(`Built main.js and styles.css. Not installed, because ${pluginsDir} does not exist.`);
  }
}
