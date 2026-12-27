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
  readText(maxLines: number, maxChars?: number): string;
  remove(): void;
}

interface OutputView {
  el: HTMLElement;
  state: HTMLElement;
  label: HTMLElement;
  button: HTMLElement;
  pre: HTMLElement;
}

const MAX_RETAINED_LINES = 2_000;
const MAX_LINE_CHARS = 8_192;
const MAX_RETAINED_CHARS = 512_000;
const MAX_IMAGES = 20;
const DEFAULT_MAX_SAVED_CHARS = 65_536;

// Shows what a run prints, under its block. onButton stops a running block and closes a finished one.
export function createOutputPanel(onButton: () => void): OutputPanel {
  const started = Date.now();
  const images: string[] = [];
  let views: OutputView[] = [];
  let lines: string[] = [""];
  let totalChars = 0;
  let wasTruncated = false;
  let exit: (RunEvent & { type: "exit" }) | undefined;
  let finalLabel = "";
  let isDrawQueued = false;
  let endsInReturn = false;

  const pruneDetachedViews = (): void => {
    // Only prune once the view was ever attached to a real DOM (unit tests use proxy views where isConnected is undefined).
    views = views.filter((view) => view.el.isConnected !== false);
  };

  const getDisplayText = (): string => {
    const joined = lines.join("\n");
    return wasTruncated ? `(earlier output truncated)\n${joined}` : joined;
  };

  const appendPart = (part: string): void => {
    if (part === "") return;
    const pieces = part.split("\n");
    for (let i = 0; i < pieces.length; i++) {
      if (i > 0) {
        lines.push("");
        totalChars += 1;
      }
      const lastIdx = lines.length - 1;
      const current = lines[lastIdx] ?? "";
      const piece = pieces[i] ?? "";
      if (current.length >= MAX_LINE_CHARS) {
        if (!current.endsWith(" ...")) {
          lines[lastIdx] = current.slice(0, MAX_LINE_CHARS - 4) + " ...";
          totalChars += lines[lastIdx]!.length - current.length;
        }
        wasTruncated = true;
        continue;
      }
      const room = MAX_LINE_CHARS - current.length;
      if (piece.length > room) {
        const nextLine = (current + piece.slice(0, room)).slice(0, MAX_LINE_CHARS - 4) + " ...";
        totalChars += nextLine.length - current.length;
        lines[lastIdx] = nextLine;
        wasTruncated = true;
      } else {
        lines[lastIdx] = current + piece;
        totalChars += piece.length;
      }
    }
    while (lines.length > MAX_RETAINED_LINES || (lines.length > 1 && totalChars > MAX_RETAINED_CHARS)) {
      const removed = lines.shift() ?? "";
      totalChars -= removed.length + 1;
      wasTruncated = true;
    }
  };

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
    // textContent shows markup a program prints as plain characters, so output can never run as HTML inside Obsidian.
    view.pre.textContent = getDisplayText();
    view.pre.scrollTop = view.pre.scrollHeight;
  };

  const draw = (): void => {
    isDrawQueued = false;
    pruneDetachedViews();
    views.forEach(drawText);
  };

  const ticker = window.setInterval(() => {
    pruneDetachedViews();
    views.forEach(drawStatus);
  }, 1000);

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
        void navigator.clipboard.writeText(getDisplayText().replace(/\s+$/, "")).then(() => {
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
        if (images.length >= MAX_IMAGES) return;
        images.push(event.base64);
        pruneDetachedViews();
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
      // Terminal colour/title codes (CSI and OSC) mean nothing here and would show as stray characters.
      let chunk = (endsInReturn ? "\r" : "") + event.text
        .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
        .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
      // A return at the very end may be the first half of a line ending, so it waits for the next chunk.
      endsInReturn = chunk.endsWith("\r");
      if (endsInReturn) chunk = chunk.slice(0, -1);
      // A lone return starts the line over, which is how a progress bar redraws itself.
      chunk.replace(/\r\n/g, "\n").split("\r").forEach((part, i) => {
        if (i > 0) {
          const lastIdx = lines.length - 1;
          totalChars -= (lines[lastIdx] ?? "").length;
          lines[lastIdx] = "";
        }
        appendPart(part);
      });
      // A program that prints in a tight loop would otherwise redraw thousands of times a second.
      if (!isDrawQueued) {
        isDrawQueued = true;
        window.setTimeout(draw, 100);
      }
    },
    readText(maxSavedLines, maxSavedChars = DEFAULT_MAX_SAVED_CHARS) {
      const trimmed = lines.join("\n").replace(/\s+$/, "");
      if (trimmed === "") return "";
      const allLines = trimmed.split("\n");
      let cut = wasTruncated;
      let kept = allLines;
      if (kept.length > maxSavedLines) {
        kept = kept.slice(-maxSavedLines);
        cut = true;
      }
      let joined = kept.join("\n");
      if (joined.length > maxSavedChars) {
        joined = joined.slice(-maxSavedChars);
        cut = true;
      }
      if (!cut) return joined;
      return `(output cut to its last ${Math.min(allLines.length, maxSavedLines)} lines)\n${joined}`;
    },
    remove() {
      window.clearInterval(ticker);
      for (const view of views) view.el.remove();
      views = [];
    },
  };
}
