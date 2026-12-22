// The parts of Obsidian that the editor uses, for a page without Obsidian.
import { StateField } from "@codemirror/state";

export const editorInfoField = StateField.define<unknown>({ create: () => null, update: (value) => value });
export class MarkdownView {}

const createElement = (tag: string, { cls = "", text = "" } = {}): HTMLElement => {
  const el = document.createElement(tag);
  el.className = cls;
  el.textContent = text;
  return el;
};
Object.assign(HTMLElement.prototype, {
  createEl(this: HTMLElement, tag: string, options?: object) {
    return this.appendChild(createElement(tag, options));
  },
  createDiv(this: HTMLElement, options?: object) {
    return this.appendChild(createElement("div", options));
  },
  appendText(this: HTMLElement, text: string) {
    this.append(text);
  },
  isShown(this: HTMLElement) {
    return this.offsetParent !== null;
  },
});
Object.assign(window, { createDiv: (options?: object) => createElement("div", options) });
