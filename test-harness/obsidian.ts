import { EditorSelection, StateEffect, StateField, type Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";

export const setLivePreviewEffect = StateEffect.define<boolean>();

export const editorLivePreviewField = StateField.define<boolean>({
  create: () => true,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setLivePreviewEffect)) return effect.value;
    }
    return value;
  },
});

export const editorInfoField = StateField.define<unknown>({
  create: () => null,
  update: (value) => value,
});

export class MarkdownView {}

export async function loadPrism(): Promise<null> {
  return null;
}

interface MenuItemRecord {
  title: string;
  icon?: string;
  section?: string;
  click: () => void;
}

export function createMenuStub() {
  const items: MenuItemRecord[] = [];
  return {
    items,
    addItem(configure: (item: {
      setTitle: (title: string) => unknown;
      setIcon: (icon: string) => unknown;
      setSection: (section: string) => unknown;
      onClick: (cb: () => void) => unknown;
    }) => void) {
      const record: MenuItemRecord = { title: "", click: () => undefined };
      const builder = {
        setTitle(title: string) {
          record.title = title;
          return builder;
        },
        setIcon(icon: string) {
          record.icon = icon;
          return builder;
        },
        setSection(section: string) {
          record.section = section;
          return builder;
        },
        onClick(cb: () => void) {
          record.click = cb;
          return builder;
        },
      };
      configure(builder);
      items.push(record);
    },
  };
}

export function createEditorAdapter(view: EditorView) {
  const toPos = (offset: number) => {
    const line = view.state.doc.lineAt(offset);
    return { line: line.number - 1, ch: offset - line.from };
  };
  const toOffset = (pos: { line: number; ch: number }) => {
    const line = view.state.doc.line(Math.max(1, Math.min(view.state.doc.lines, pos.line + 1)));
    return Math.min(line.to, line.from + Math.max(0, pos.ch));
  };

  return {
    cm: view,
    getValue: () => view.state.doc.toString(),
    getLine: (lineIndex: number) => view.state.doc.line(lineIndex + 1).text,
    getCursor(which?: "from" | "to" | "head" | "anchor") {
      const main = view.state.selection.main;
      if (which === "from") return toPos(main.from);
      if (which === "to") return toPos(main.to);
      if (which === "anchor") return toPos(main.anchor);
      return toPos(main.head);
    },
    somethingSelected: () => !view.state.selection.main.empty,
    setCursor(pos: { line: number; ch: number }) {
      view.dispatch({ selection: EditorSelection.cursor(toOffset(pos)) });
    },
    replaceRange(text: string, from: { line: number; ch: number }, to: { line: number; ch: number }) {
      view.dispatch({ changes: { from: toOffset(from), to: toOffset(to), insert: text } });
    },
    focus: () => view.focus(),
  };
}

interface WorkspaceEventRef {
  name: string;
  callback: (...args: unknown[]) => void;
}

interface CommandRecord {
  id: string;
  name: string;
  editorCallback?: (editor: ReturnType<typeof createEditorAdapter>) => void;
  editorCheckCallback?: (checking: boolean, editor: ReturnType<typeof createEditorAdapter>) => boolean;
}

export class Plugin {
  app: {
    workspace: {
      on: (name: string, callback: (...args: unknown[]) => void) => WorkspaceEventRef;
      trigger: (name: string, ...args: unknown[]) => void;
    };
  };
  manifest: unknown;
  editorExtensions: Extension[] = [];
  commands: CommandRecord[] = [];

  private listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  constructor(app?: Plugin["app"], manifest?: unknown) {
    this.manifest = manifest ?? {};
    const listeners = this.listeners;
    this.app = app ?? {
      workspace: {
        on(name, callback) {
          let bucket = listeners.get(name);
          if (!bucket) {
            bucket = new Set();
            listeners.set(name, bucket);
          }
          bucket.add(callback);
          return { name, callback };
        },
        trigger(name, ...args) {
          for (const callback of listeners.get(name) ?? []) callback(...args);
        },
      },
    };
  }

  registerEditorExtension(extension: Extension): void {
    this.editorExtensions.push(extension);
  }

  registerEvent(_ref: WorkspaceEventRef): void {}

  addCommand(command: CommandRecord): CommandRecord {
    this.commands.push(command);
    return command;
  }
}

interface CreateElementOptions {
  cls?: string;
  text?: string;
  attr?: Record<string, string>;
}

export function setIcon(parent: HTMLElement, iconId: string): void {
  const svgNs = "http://www.w3.org/2000/svg";
  parent.textContent = "";
  const name = iconId.replace(/^lucide-/, "");
  const svg = document.createElementNS(svgNs, "svg");
  svg.setAttribute("xmlns", svgNs);
  svg.setAttribute("width", "24");
  svg.setAttribute("height", "24");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("class", `svg-icon lucide-${name}`);
  if (name === "play") {
    const poly = document.createElementNS(svgNs, "polygon");
    poly.setAttribute("points", "6 3 20 12 6 21 6 3");
    svg.appendChild(poly);
  } else if (name === "copy") {
    const rect = document.createElementNS(svgNs, "rect");
    rect.setAttribute("width", "14");
    rect.setAttribute("height", "14");
    rect.setAttribute("x", "8");
    rect.setAttribute("y", "8");
    rect.setAttribute("rx", "2");
    rect.setAttribute("ry", "2");
    const path = document.createElementNS(svgNs, "path");
    path.setAttribute("d", "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2");
    svg.append(rect, path);
  } else {
    const circle = document.createElementNS(svgNs, "circle");
    circle.setAttribute("cx", "12");
    circle.setAttribute("cy", "12");
    circle.setAttribute("r", "8");
    svg.appendChild(circle);
  }
  parent.appendChild(svg);
}

function createObsidianElement(tag: string, options?: CreateElementOptions): HTMLElement {
  const el = document.createElement(tag);
  if (options?.cls) el.className = options.cls;
  if (options?.text) el.textContent = options.text;
  if (options?.attr) {
    for (const [key, value] of Object.entries(options.attr)) el.setAttribute(key, value);
  }
  return el;
}

Object.assign(HTMLElement.prototype, {
  createEl(this: HTMLElement, tag: string, options?: CreateElementOptions) {
    return this.appendChild(createObsidianElement(tag, options));
  },
  createDiv(this: HTMLElement, options?: CreateElementOptions) {
    return this.appendChild(createObsidianElement("div", options));
  },
  appendText(this: HTMLElement, text: string) {
    this.append(text);
  },
  addClass(this: HTMLElement, ...classes: string[]) {
    this.classList.add(...classes.flatMap((name) => name.split(/\s+/).filter(Boolean)));
  },
  toggleClass(this: HTMLElement, cls: string, value: boolean) {
    this.classList.toggle(cls, value);
  },
  hasClass(this: HTMLElement, cls: string) {
    return this.classList.contains(cls);
  },
  isShown(this: HTMLElement) {
    return this.offsetParent !== null;
  },
});

Object.assign(window, {
  createDiv: (options?: CreateElementOptions) => createObsidianElement("div", options),
  createEl: (tag: string, options?: CreateElementOptions) => createObsidianElement(tag, options),
});
