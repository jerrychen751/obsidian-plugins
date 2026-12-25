# Obsidian plugins

Plugins I wrote for my own Obsidian vault. Each folder is one plugin.

- `code-extension`: makes code blocks work more like an editor.
    - Highlights with Winter is Coming (light) and One Dark Pro (dark) using the grammars VS Code uses, through [Shiki](https://shiki.style), following Obsidian's theme by default.
    - Adds line numbers, auto-indent, Tab and Shift+Tab, and a comment shortcut inside code blocks.
    - Runs Python, JavaScript, TypeScript, shell and C++ blocks and shows the output under the block. Python blocks in one note share a session, so variables carry over.
    - Checks CUDA, C++, C, Python, TypeScript and JavaScript blocks in the editor: underlines errors, warnings and unknown names, and shows the signature and documentation of the name under the mouse.
    - Opens a terminal pane.
- `structured-outline`: an outline of the current note for the sidebar that renders LaTeX math in headings.
    - Highlights the heading you have scrolled to, and jumps to a heading when you click it.
    - Collapses single headings or all of them, opens the tree down to a heading level with a slider, and filters headings as you type.
    - Moves a whole section when you drag its heading before, after or into another one. The headings in it take the level of their new place, and one undo reverts the move.
    - Shows a preview of the section when you hold Cmd (Ctrl on Windows and Linux) over its heading.
- `workspace-memory`: switches between the workspaces of Obsidian's own Workspaces plugin, which has to be turned on, and brings each one back the way you left it.
    - Opens a switcher from the status bar or a command, with keys to switch, save, rename and delete workspaces.
    - Adds a command for each workspace, so that each one can have its own shortcut.
    - Restores the scroll position of every tab and the open folders of the file explorer.
- `dropdown-blocks`: colorless, collapsible dropdown sections in Live Preview whose contents edit as normal Markdown with no quote prefixes.
    - Starts collapsed when a note opens, highlights the full expandable section on hover, toggles when clicking anywhere on the title (with a hover edit button for the title), and auto-expands when search jumps inside.
    - Adds right-click editor menu items and commands to insert a dropdown, turn a line into one, wrap a selection, edit the title, toggle, unwrap, or collapse and expand all.
    - Stores boundaries in `%%dropdown%%` / `%%/dropdown%%` Obsidian comments so tags stay indexed, list indents and `code-extension` code blocks stay intact, and markers stay hidden in Live Preview and Reading View.

## Running code

`code-extension` runs code with your full user permissions and no sandbox. No code from a note runs until you click Run. Run, the terminal and the checks need macOS; highlighting and the editing keys work everywhere, phones included.

## Checking code

The checks only read the code of a note, and never run or change it. They need a language server for each group of languages, and the others work without the missing one:

- CUDA, C++ and C: clangd, from `brew install llvm`. CUDA also needs a clangd settings file (`~/Library/Preferences/clangd/config.yaml`) with the flags for `.cu` files and the path of the CUDA headers.
- Python: basedpyright, from `uv tool install basedpyright`. It runs the interpreter of the note to find the installed packages.
- TypeScript and JavaScript: Node.js, and the `tsserver.js` that comes with VS Code or with TypeScript up to version 6.

Files in the vault can make a server run a program: the interpreter that a note names, a `.venv` folder, or the settings file of a server. All of them count only once you have agreed to run code and while the Run button is turned on, and otherwise a block also does not find modules and headers that lie next to its note.

A server starts with the first block that needs it, and stops after five minutes without use and when Obsidian quits. The settings can turn the checks off, name the path of each server, and check each Python block by itself. Names from an earlier block count as known in Python only.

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

Every plugin has tests that need nothing else installed:

```bash
npm test
```

`code-extension` and `dropdown-blocks` also have browser editor tests (`npm run test:editor`) built on the shared Obsidian stylesheet and Live Preview harness in `test-harness/`. `code-extension` adds a language-server suite (`npm run test:lsp`) as well. Set `PLAYWRIGHT_CORE` to the folder of `playwright-core` when running `test:editor`:

```bash
npm run test:lsp
```

```bash
PLAYWRIGHT_CORE="/path/to/node_modules/playwright-core" npm run test:editor
```

## Credits

`code-extension/src/OneDark-Pro.json` is the theme file from [Binaryify/OneDark-Pro](https://github.com/Binaryify/OneDark-Pro), copied unchanged under its MIT license, which is in `code-extension/src/OneDark-Pro.LICENSE`. `code-extension/src/winter-is-coming-light.json` is the light theme file from [johnpapa/vscode-winteriscoming](https://github.com/johnpapa/vscode-winteriscoming), copied unchanged under its MIT license, which is in `code-extension/src/winter-is-coming-light.LICENSE`. The copy icon drawn in `code-extension/styles.css` is from [Lucide](https://lucide.dev), under its ISC license. Everything else is under the MIT license in `LICENSE`.
