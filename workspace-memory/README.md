# Workspace Memory

Switches, saves, renames, and deletes Obsidian workspaces (using the core Workspaces plugin), and restores tab scroll positions and file explorer folder states per workspace.

## Requirements

- Enable Obsidian's built-in **Workspaces** core plugin (`Settings -> Core plugins -> Workspaces`).

## Features

- Quick switcher modal from the desktop status bar, mobile ribbon icon, or command palette (`Open switcher`)
- Clickable row buttons (save, rename, delete) plus OS-aware keyboard shortcuts
- Per-workspace `Load <workspace>` commands so you can bind individual hotkeys, plus `Go to next workspace`
- Restores scroll position for Markdown notes, PDFs, and ephemeral views across workspace switches, tab restores, and pop-out windows
- Remembers expanded file explorer folders per workspace
- Desktop and mobile support (`isDesktopOnly: false`)

## Build & Install

Requires Node.js >= 22.18.0:

```bash
npm install
npm run build
```

Copy `main.js`, `manifest.json`, and `styles.css` into `<vault>/.obsidian/plugins/workspace-memory/`, or build directly into a vault:

```bash
OBSIDIAN_PLUGINS_DIR="/path/to/vault/.obsidian/plugins" npm run build
```

## Tests

```bash
npm run check
npm test
```
