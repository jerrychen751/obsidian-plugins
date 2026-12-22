# Obsidian plugins

Plugins I wrote for my own Obsidian vault. Each folder is one plugin.

- `code-extension`: makes code blocks work more like an editor.
    - Highlights with Winter is Coming (light) and One Dark Pro (dark) using the grammars VS Code uses, through [Shiki](https://shiki.style), following Obsidian's theme by default.
    - Adds line numbers, auto-indent, Tab and Shift+Tab, and a comment shortcut inside code blocks.
    - Runs Python, JavaScript, TypeScript, shell and C++ blocks and shows the output under the block. Python blocks in one note share a session, so variables carry over.
    - Opens a terminal pane.
- `structured-outline`: an outline of the current note for the sidebar that renders LaTeX math in headings, with collapsing, a filter, and a highlight that follows the scroll position.
- `workspace-scroll-memory`: remembers the scroll position of every tab per workspace, and restores it when you switch workspaces.

## Running code

`code-extension` runs code with your full user permissions and no sandbox. Nothing runs until you click Run. Run and the terminal need macOS; highlighting and the editing keys work everywhere, phones included.

## Building

Each plugin builds from its own folder.

```bash
npm install
```

```bash
npm run build
```

The build then copies the plugin into the vault's `.obsidian/plugins` folder. That folder defaults to my own vault on iCloud, so set `OBSIDIAN_PLUGINS_DIR` to yours:

```bash
OBSIDIAN_PLUGINS_DIR="/path/to/vault/.obsidian/plugins" npm run build
```

When the folder does not exist, the build still runs and skips the copy.

## Credits

`code-extension/src/OneDark-Pro.json` is the theme file from [Binaryify/OneDark-Pro](https://github.com/Binaryify/OneDark-Pro), copied unchanged under its MIT license, which is in `code-extension/src/OneDark-Pro.LICENSE`. `code-extension/src/winter-is-coming-light.json` is the light theme file from [johnpapa/vscode-winteriscoming](https://github.com/johnpapa/vscode-winteriscoming), copied unchanged under its MIT license, which is in `code-extension/src/winter-is-coming-light.LICENSE`. The copy icon drawn in `code-extension/styles.css` is from [Lucide](https://lucide.dev), under its ISC license. Everything else is under the MIT license in `LICENSE`.
