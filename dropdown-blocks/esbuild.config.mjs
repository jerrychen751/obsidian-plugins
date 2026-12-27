import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

const pluginsDir = process.env.OBSIDIAN_PLUGINS_DIR;

await build({
  entryPoints: ["src/main.ts"],
  outfile: "main.js",
  bundle: true,
  format: "cjs",
  target: "es2022",
  minify: true,
  // Obsidian provides these at runtime; bundling a second copy of CodeMirror breaks editor extensions.
  external: ["obsidian", "electron", "@codemirror/*", "@lezer/*"],
});

if (pluginsDir) {
  if (existsSync(pluginsDir)) {
    const pluginDir = join(pluginsDir, "dropdown-blocks");
    mkdirSync(pluginDir, { recursive: true });
    for (const file of ["main.js", "manifest.json", "styles.css"]) copyFileSync(file, join(pluginDir, file));
  } else {
    console.warn(`Built main.js. Skipped copy because OBSIDIAN_PLUGINS_DIR does not exist: ${pluginsDir}`);
  }
}
