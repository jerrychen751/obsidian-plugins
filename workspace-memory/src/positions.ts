export interface Position {
  // The scroll line of a note.
  line?: number;
  // The scroll offset in pixels of any other view that scrolls.
  top?: number;
  // The state of a view that does not scroll, such as a drawing.
  e?: Record<string, unknown>;
}

// Positions under "workspace::path::n", where n tells apart several tabs with the same file.
export type Positions = Record<string, Position>;

// Gives every key the workspace name and the path that change returns, drops the keys for which it returns null, and returns whether anything is different now.
export function rewriteKeys(positions: Positions, change: (name: string, path: string) => [name: string, path: string] | null): boolean {
  let hasChanged = false;
  for (const [key, position] of Object.entries(positions)) {
    // The name of a workspace may contain "::" itself, and a path never does.
    const [, name, path, n] = /^(.*)::(.*)::(\d+)$/.exec(key) ?? [];
    if (name === undefined || path === undefined) continue;
    const changed = change(name, path);
    const newKey = changed && [...changed, n].join("::");
    if (newKey === key) continue;
    if (newKey !== null) positions[newKey] = position;
    delete positions[key];
    hasChanged = true;
  }
  return hasChanged;
}
