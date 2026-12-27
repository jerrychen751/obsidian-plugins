export interface Position {
  // The scroll line of a note.
  line?: number;
  // The scroll offset in pixels of any other view that scrolls.
  top?: number;
  // The state of a view that does not scroll, such as a drawing.
  e?: Record<string, unknown>;
}

// Positions keyed by JSON.stringify([workspace, path, n]), where n tells apart several tabs with the same file.
export type Positions = Record<string, Position>;

export const MAX_EPHEMERAL_JSON_CHARS = 16_384;
const FORBIDDEN_WORKSPACE_NAMES = new Set(["", "__proto__", "constructor", "prototype"]);

export function isValidWorkspaceName(name: string): boolean {
  const trimmed = name.trim();
  return !FORBIDDEN_WORKSPACE_NAMES.has(trimmed);
}

export function makePositionKey(workspace: string, path: string, index: number): string {
  return JSON.stringify([workspace, path, index]);
}

export function parsePositionKey(key: string): [workspace: string, path: string, index: number] | null {
  if (key.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(key);
      if (
        Array.isArray(parsed) &&
        parsed.length === 3 &&
        typeof parsed[0] === "string" &&
        typeof parsed[1] === "string" &&
        typeof parsed[2] === "number" &&
        Number.isInteger(parsed[2]) &&
        parsed[2] >= 1
      ) {
        return [parsed[0], parsed[1], parsed[2]];
      }
    } catch {
      // Fall through to legacy format.
    }
  }
  const match = /^(.*)::(.*)::(\d+)$/.exec(key);
  if (!match || match[1] === undefined || match[2] === undefined || match[3] === undefined) return null;
  const index = Number(match[3]);
  if (!Number.isInteger(index) || index < 1) return null;
  return [match[1], match[2], index];
}

function sanitizePosition(raw: unknown): Position | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const clean: Position = {};
  if (typeof record.line === "number" && Number.isFinite(record.line)) clean.line = record.line;
  if (typeof record.top === "number" && Number.isFinite(record.top)) clean.top = record.top;
  if (typeof record.e === "object" && record.e !== null && !Array.isArray(record.e)) {
    try {
      const serialized = JSON.stringify(record.e);
      if (serialized.length <= MAX_EPHEMERAL_JSON_CHARS) {
        clean.e = JSON.parse(serialized) as Record<string, unknown>;
      }
    } catch {
      // Ignore unserializable ephemeral state.
    }
  }
  return clean.line !== undefined || clean.top !== undefined || clean.e !== undefined ? clean : null;
}

export function sanitizePositions(raw: unknown, validWorkspaces?: Set<string>): { positions: Positions; migrated: boolean } {
  const positions = Object.create(null) as Positions;
  let migrated = false;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { positions, migrated: raw !== null && raw !== undefined };
  }
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const parsed = parsePositionKey(key);
    if (!parsed) {
      migrated = true;
      continue;
    }
    const [workspace, path, index] = parsed;
    if (workspace !== "" && !isValidWorkspaceName(workspace)) {
      migrated = true;
      continue;
    }
    if (validWorkspaces && workspace !== "" && !validWorkspaces.has(workspace)) {
      migrated = true;
      continue;
    }
    const clean = sanitizePosition(value);
    if (!clean) {
      migrated = true;
      continue;
    }
    const canonical = makePositionKey(workspace, path, index);
    if (canonical !== key) migrated = true;
    positions[canonical] = clean;
  }
  return { positions, migrated };
}

// Gives every key the workspace name and the path that change returns, drops the keys for which it returns null, and returns whether anything is different now.
export function rewriteKeys(positions: Positions, change: (name: string, path: string) => [name: string, path: string] | null): boolean {
  const updates: Array<{ oldKey: string; newKey: string | null; position: Position }> = [];
  for (const [key, position] of Object.entries(positions)) {
    const parsed = parsePositionKey(key);
    if (!parsed) continue;
    const [name, path, index] = parsed;
    const changed = change(name, path);
    const newKey = changed ? makePositionKey(changed[0], changed[1], index) : null;
    if (newKey === key) continue;
    updates.push({ oldKey: key, newKey, position });
  }
  if (updates.length === 0) return false;
  for (const { oldKey } of updates) delete positions[oldKey];
  for (const { newKey, position } of updates) {
    if (newKey !== null) positions[newKey] = position;
  }
  return true;
}
