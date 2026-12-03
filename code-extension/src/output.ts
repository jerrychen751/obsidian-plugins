import { setIcon } from "obsidian";
import type { RunEvent } from "./runner";

export interface OutputPanel {
  images: string[];
  // A new element that shows the run. A note open in two panes needs two, because an element lives in one place.
  createView(): HTMLElement;
  // For a view the editor has thrown away, so it is no longer drawn into.
  dropView(el: HTMLElement): void;
  addEvent(event: RunEvent): void;
  // The text to save in the note: the last lines of what the program printed.
  readText(maxLines: number): string;
  remove(): void;
}

interface OutputView {
  el: HTMLElement;
  state: HTMLElement;
  label: HTMLElement;
  button: HTMLElement;
  pre: HTMLElement;
}

// Shows what a run prints, under its block. onButton stops a running block and closes a finished one.
export function createOutputPanel(onButton: () => void): OutputPanel {
  const maxChars = 1_000_000;
  const maxLines = 2000;
  const started = Date.now();
  const images: string[] = [];
  let views: OutputView[] = [];
  let text = "";
  let exit: (RunEvent & { type: "exit" }) | undefined;
  let finalLabel = "";
  let isDrawQueued = false;
  let endsInReturn = false;

  const drawStatus = (view: OutputView): void => {
    view.label.setText(exit ? finalLabel : `${Math.round((Date.now() - started) / 1000)}s`);
    if (!exit) return;
    view.el.removeClass("is-running");
    view.el.toggleClass("is-failed", exit.code !== 0);
    setIcon(view.state, exit.code === 0 ? "check" : "x");
    setIcon(view.button, "x");
    view.button.setAttribute("aria-label", "Close");
  };

  const drawText = (view: OutputView): void => {
    const lines = text.split("\n");
    // textContent shows markup a program prints as plain characters, so output can never run as HTML inside Obsidian.
    view.pre.textContent = lines.length > maxLines ? lines.slice(-maxLines).join("\n") : text;
    view.pre.scrollTop = view.pre.scrollHeight;
  };

  const draw = (): void => {
    isDrawQueued = false;
    views.forEach(drawText);
  };

  const ticker = window.setInterval(() => views.forEach(drawStatus), 1000);

  return {
    images,
    createView() {
      const el = document.createElement("div");
      el.className = "code-extension-output is-running";
      const status = el.createDiv({ cls: "code-extension-output-status" });
      const state = status.createSpan({ cls: "code-extension-state" });
      setIcon(state, "loader-circle");
      const label = status.createSpan();
      const actions = status.createDiv({ cls: "code-extension-actions" });
      const copy = actions.createEl("button", { cls: "code-extension-icon", attr: { "aria-label": "Copy output" } });
      setIcon(copy, "copy");
      copy.addEventListener("click", () => {
        void navigator.clipboard.writeText(text.replace(/\s+$/, "")).then(() => {
          setIcon(copy, "check");
          window.setTimeout(() => setIcon(copy, "copy"), 1000);
        });
      });
      const button = actions.createEl("button", { cls: "code-extension-icon", attr: { "aria-label": "Stop" } });
      setIcon(button, "square");
      button.addEventListener("click", onButton);
      const view: OutputView = { el, state, label, button, pre: el.createEl("pre") };
      for (const base64 of images) el.createEl("img", { attr: { src: "data:image/png;base64," + base64 } });
      drawStatus(view);
      drawText(view);
      views.push(view);
      return el;
    },
    dropView(el) {
      views = views.filter((view) => view.el !== el);
    },
    addEvent(event) {
      if (event.type === "image") {
        images.push(event.base64);
        for (const view of views) view.el.createEl("img", { attr: { src: "data:image/png;base64," + event.base64 } });
        return;
      }
      if (event.type === "exit") {
        window.clearInterval(ticker);
        const seconds = ((Date.now() - started) / 1000).toFixed(1) + "s";
        finalLabel = event.code === 0 ? seconds : event.code === null ? `${seconds}, stopped` : `${seconds}, exit code ${event.code}`;
        exit = event;
        draw();
        views.forEach(drawStatus);
        return;
      }
      // Terminal colour codes mean nothing here and would show as stray characters.
      let chunk = (endsInReturn ? "\r" : "") + event.text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
      // A return at the very end may be the first half of a line ending, so it waits for the next chunk.
      endsInReturn = chunk.endsWith("\r");
      if (endsInReturn) chunk = chunk.slice(0, -1);
      // A lone return starts the line over, which is how a progress bar redraws itself.
      chunk.replace(/\r\n/g, "\n").split("\r").forEach((part, i) => {
        if (i > 0) text = text.slice(0, text.lastIndexOf("\n") + 1);
        text += part;
      });
      if (text.length > maxChars) text = text.slice(-maxChars);
      // A program that prints in a tight loop would otherwise redraw thousands of times a second.
      if (!isDrawQueued) {
        isDrawQueued = true;
        window.setTimeout(draw, 100);
      }
    },
    readText(maxSavedLines) {
      const lines = text.replace(/\s+$/, "").split("\n");
      if (lines.length <= maxSavedLines) return lines.join("\n");
      return [`(output cut to its last ${maxSavedLines} lines)`, ...lines.slice(-maxSavedLines)].join("\n");
    },
    remove() {
      window.clearInterval(ticker);
      for (const view of views) view.el.remove();
      views = [];
    },
  };
}
