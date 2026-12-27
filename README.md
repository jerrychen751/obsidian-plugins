# Obsidian Plugins

Four focused Obsidian plugins. Each folder is a standalone plugin with its own build, manifest, and tests.

- `code-extension`: IDE-like code blocks in Obsidian.
  - Syntax highlights fenced blocks with Winter is Coming (light) and One Dark Pro (dark) using VS Code TextMate grammars via [Shiki](https://shiki.style), following Obsidian's theme by default.
  - Adds line numbers, auto-indent on Enter, Tab/Shift+Tab indentation, and language-aware Toggle comment (`Cmd+/` on macOS, `Ctrl+/` on Windows and Linux).
  - Runs Python, JavaScript, TypeScript, shell, and C++ blocks and displays or saves output directly below the block. Python blocks in a note can share a persistent session.
  - Checks CUDA, C++, C, Python, TypeScript, and JavaScript blocks in Live Preview/Source Mode with underlines for errors, warnings, and unknown names plus hover signatures and documentation.
  - Opens an integrated terminal pane on macOS and Linux.
- `dropdown-blocks`: colorless, collapsible dropdown sections in Live Preview whose contents edit as plain Markdown with no blockquote prefixes.
  - Collapses and expands in Live Preview while keeping full Markdown formatting, lists, callouts, math, and code blocks intact; Reading View renders expanded content with Obsidian hiding `%%dropdown%%` / `%%/dropdown%%` comment markers natively.
  - Provides right-click menu actions and commands to insert, turn a line into a dropdown, wrap a selection, edit the title, toggle, unwrap, or expand/collapse all.
- `structured-outline`: sidebar note outline that renders LaTeX math and inline code in headings.
  - Tracks scroll position (including pop-out windows), collapses headings, adjusts depth with a level slider, filters live, and reorders whole sections via drag-and-drop with single-step undo.
- `workspace-memory`: manages layouts of Obsidian's core Workspaces plugin and restores scroll positions and open file-explorer folders per workspace.
  - Quick switcher from the desktop status bar, mobile ribbon icon, or command palette with clickable row actions and OS-aware keyboard shortcuts.
  - Registers per-workspace `Load <workspace>` commands for custom hotkeys.

## Platform Support

- Highlighting and editing keys in `code-extension`, plus all of `dropdown-blocks`, `structured-outline`, and `workspace-memory`: macOS, Linux, Windows, iOS, and Android (`isDesktopOnly: false`).
- Code execution and language-server checks in `code-extension`: macOS, Linux, and Windows desktop.
- Integrated terminal in `code-extension`: macOS and Linux desktop (uses Python's POSIX `pty` module).

## Security & Trust Model (`code-extension`)

- Code you run executes with your normal user permissions and no sandbox. Nothing executes until you click **Run** and confirm the warning dialog.
- Run approval is stored **only on the local device** (`localStorage`), never in synced `data.json`, and is tied to a hash of your configured commands and tool paths. If `data.json` changes through vault sync, custom tool paths are ignored for auto-started language servers and you are asked to re-confirm before running code.
- Vault-local `.venv` interpreters, note `python` frontmatter paths, and server config files (such as `.clangd`) are used by language servers only after you approve running code on the current device and while **Show the Run button** is enabled.

## Language Servers (`code-extension`)

Each language server is optional; missing servers do not block the others:

- **CUDA, C++, C**: `clangd` (macOS: `brew install llvm`; Linux: `apt install clangd` or `dnf install clang-tools-extra`; Windows: `winget install LLVM.LLVM`).
- **Python**: `basedpyright-langserver` (`uv tool install basedpyright` or `pip install basedpyright`).
- **TypeScript / JavaScript**: Node.js plus `tsserver.js` (bundled with VS Code/Cursor/VSCodium or `npm install -g typescript`).

Servers start lazily on the first matching code block and shut down after the configured idle timeout or when Obsidian quits.

## Building & Installing

Requires Node.js >= 22.18.0. From any plugin folder:

```bash
npm install
npm run build
```

This produces `main.js` (and `styles.css` for `code-extension`) in the plugin folder. Copy `main.js`, `manifest.json`, and `styles.css` into `<your-vault>/.obsidian/plugins/<plugin-id>/`, or pass `OBSIDIAN_PLUGINS_DIR` to copy automatically on build:

```bash
OBSIDIAN_PLUGINS_DIR="/path/to/your/vault/.obsidian/plugins" npm run build
```

## Testing

Each plugin includes typechecking and unit tests that need no external services:

```bash
npm run check
npm test
```

`code-extension` also includes a live language-server integration suite (`npm run test:lsp`), and both `code-extension` and `dropdown-blocks` include headless Chromium editor tests (`npm run test:editor`) using Obsidian's real stylesheet via `test-harness/`. Set `PLAYWRIGHT_CORE` if `playwright-core` is installed outside `node_modules`, and `OBSIDIAN_ASAR` if Obsidian is installed in a non-default location:

```bash
npm run test:lsp
PLAYWRIGHT_CORE="/path/to/node_modules/playwright-core" npm run test:editor
```

## Credits

- `code-extension/src/OneDark-Pro.json` is from [Binaryify/OneDark-Pro](https://github.com/Binaryify/OneDark-Pro) (MIT license in `code-extension/src/OneDark-Pro.LICENSE`).
- `code-extension/src/winter-is-coming-light.json` is from [johnpapa/vscode-winteriscoming](https://github.com/johnpapa/vscode-winteriscoming) (MIT license in `code-extension/src/winter-is-coming-light.LICENSE`).
- The copy icon in `code-extension/src/styles.css` is from [Lucide](https://lucide.dev) (ISC license).
- Everything else is MIT licensed (see `LICENSE`).
