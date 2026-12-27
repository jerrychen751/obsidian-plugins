# Structured Outline

A sidebar outline for Obsidian that renders LaTeX math in headings, tracks your scroll position (including in pop-out windows), and lets you reorder whole sections by drag-and-drop.

## Features

- Renders inline/display LaTeX math (`$...$`, `$$...$$`) and inline code inside outline headings
- Collapses individual headings, expands/collapses all, or adjusts visible heading depth with a slider
- Filters headings live while keeping parent hierarchy visible
- Drag-and-drop section reordering that shifts nested heading levels cleanly and reverts with a single undo
- Theme-adaptive indentation guide colors and hover previews (`Cmd`/hover on macOS, `Ctrl`/hover on Windows & Linux)
- Desktop and mobile support (`isDesktopOnly: false`)

## Build & Install

Requires Node.js >= 22.18.0:

```bash
npm install
npm run build
```

Copy `main.js`, `manifest.json`, and `styles.css` into `<vault>/.obsidian/plugins/structured-outline/`, or build directly into a vault:

```bash
OBSIDIAN_PLUGINS_DIR="/path/to/vault/.obsidian/plugins" npm run build
```

## Tests

```bash
npm run check
npm test
```
