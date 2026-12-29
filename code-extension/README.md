# Code Extension

Obsidian plugin that brings editor-grade code block features to notes:

- **Syntax highlighting**: Shiki with VS Code TextMate grammars (Winter is Coming Light and One Dark Pro Dark), following Obsidian's light/dark theme or a manual override. Works on desktop and mobile.
- **Editing ergonomics**: line numbers, auto-indent after `:` and brackets, `Tab` / `Shift+Tab` line indentation, and language-aware comment toggling (`Cmd+/` on macOS, `Ctrl+/` on Windows/Linux).
- **Code execution (desktop)**: runs Python (with persistent per-note sessions), JavaScript, TypeScript (`node --experimental-strip-types`), shell, and C++ blocks and renders bounded output and matplotlib plots inline or saved back to the note.
- **Code checks & hover docs (desktop)**: integrates `clangd` (CUDA/C++/C), `basedpyright` (Python), and `tsserver` (TypeScript/JavaScript) for inline diagnostics and hover documentation. A C, C++ or CUDA block sees the definitions of the blocks above it in the same note, the nearest version first, and a block of loose member functions sees the class above it. The Python blocks of a note are checked as one file.
- **Integrated terminal (macOS and Linux)**: opens an interactive xterm.js shell pane in the active note's directory.

## Security & Trust Model

- Execution consent is stored **per machine** in Obsidian's local storage, never in vault-synced `data.json`. Syncing or cloning a vault cannot silently enable code execution or hijack custom runner/server commands without explicit confirmation on that machine.
- Language servers only read vault config files (`.clangd`, `.venv`, per-note `python` frontmatter) after execution consent is granted on the current machine and Run is enabled.

## Building & Installing

Requires Node.js >= 22.18.

```bash
npm install
npm run build
```

This generates `main.js` and the combined `styles.css` (including xterm.js styles). Copy `main.js`, `manifest.json`, and `styles.css` into `<vault>/.obsidian/plugins/code-extension/`, or pass `OBSIDIAN_PLUGINS_DIR`:

```bash
OBSIDIAN_PLUGINS_DIR="/path/to/vault/.obsidian/plugins" npm run build
```

## Testing

```bash
npm test
npm run test:lsp
PLAYWRIGHT_CORE="/path/to/node_modules/playwright-core" npm run test:editor
```
