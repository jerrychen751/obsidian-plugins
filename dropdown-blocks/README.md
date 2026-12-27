# Dropdown Blocks

Colorless, collapsible dropdown sections for Obsidian Live Preview that store plain Markdown with no blockquote prefixes.

## Features

- Collapse and expand sections in Live Preview using invisible Obsidian comment markers (`Title%%dropdown%%` ... `%%/dropdown%%`)
- Edit dropdown bodies as regular Markdown (lists, callouts, tables, math, code blocks, and nested dropdowns)
- Reading View displays dropdown content expanded with Obsidian hiding the `%%...%%` markers natively; Source Mode exposes the raw markers for manual editing
- Right-click editor menu and command palette actions to insert, turn a line into a dropdown, wrap a selection, edit the title, toggle, unwrap, or expand/collapse all
- Desktop and mobile support (`isDesktopOnly: false`) with RTL layout support and keyboard navigation

## Build & Install

Requires Node.js >= 22.18.0:

```bash
npm install
npm run build
```

Copy `main.js`, `manifest.json`, and `styles.css` into `<vault>/.obsidian/plugins/dropdown-blocks/`, or build directly into a vault:

```bash
OBSIDIAN_PLUGINS_DIR="/path/to/vault/.obsidian/plugins" npm run build
```

## Tests

```bash
npm run check
npm test
```
