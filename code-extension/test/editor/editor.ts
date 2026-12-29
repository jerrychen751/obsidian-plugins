// Shows an editor with the plugin's marks and hover cards in a browser, with Obsidian's own style sheet and the real language servers.
// Usage: PLAYWRIGHT_CORE=<folder of playwright-core> npm run test:editor [folder for screenshots]
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { createObsidianLeafHtml, loadPlaywright, readObsidianStyles } from "../../../test-harness/asar.ts";
import type { Position } from "../../src/code-intel/virtual.ts";
import { retryUntil, startService } from "../lsp/harness.ts";

const screenshotFolder = process.argv[2];
const { chromium } = await loadPlaywright();

const NOTES = {
  "wide.md": [
    "# Memory", "", "Allocate, then launch the kernel.", "",
    "```cuda", "#include <cuda_runtime.h>", "", "__global__ void scale(float* data, int n) {", "    int i = blockIdx.x * blockDim.x + threadIdx.x;", "    if (i < n) data[i] *= 2.0f;", "}", "",
    "int main() {", "    float* data;", "    cudaMalloc((void**)&data, 1024);", "    cudaMaloc(&data, 1024);", "    cudaMemcpy(data, data, 1024, cudaMemcpyHostToDevice);", "    int count = \"four\";", "    return count;", "}", "```", "",
    "```cpp", "std::vector<int> sizes = {1, 2, 3};", "sizes.push_bak(4);", "std::strng name = \"a\";", "```", "",
    "```c", "int half(int n) {", "    int unused = 0;", `    /* ${"-".repeat(80)} */ printf("%d", n);`, "    return n / 2;", "}", "```", "",
    "> ```python", "> import math", "> import os", "> print(math.sqrt(area))", "> ```", "",
    "```output", "nothing to see", "```",
  ].join("\n"),
  "narrow.md": "```ts\nconst total = [1, 2].map((n) => n * 2);\nconsole.logg(total);\n```\n\n```c\nint size = 1\n```\n\n```c\nint half = 2 /* no semicolon */\n```\n\n```ts\n/**\n * Rounds.\n * 1. Halves\n *    - half up\n * 2. Others\n */\nfunction round(n: number) { return n; }\n```",
};

const { outputFiles: [script] } = await build({ entryPoints: [fileURLToPath(new URL("page.ts", import.meta.url))], bundle: true, write: false, format: "iife", target: "es2022", loader: { ".py": "text" }, external: ["child_process", "fs", "os", "path"], nodePaths: [fileURLToPath(new URL("../../node_modules", import.meta.url))], alias: { obsidian: fileURLToPath(new URL("../../../test-harness/obsidian.ts", import.meta.url)) }, logLevel: "error" });
assert(script);

const browser = await chromium.launch();
const servers = await startService({ onFindingsChanged: (id) => void sendFindings(id) });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
const errors: string[] = [];
page.on("pageerror", (error: Error) => errors.push(String(error)));
page.on("console", (message: { type(): string; text(): string }) => message.type() === "error" && errors.push(message.text()));

async function sendFindings(id: string): Promise<void> {
  await page.evaluate(([noteId, findings]: [string, []]) => window.showFindings(noteId, findings), [id, servers.service.getFindings(id)]);
}

const readMarks = (notePath: string, className: string): Promise<string[]> => page.evaluate(([note, name]: [string, string]) => {
  const marks: string[] = [];
  let last: Element | undefined;
  for (const mark of window.editors.get(note)!.dom.querySelectorAll(`.${name}`)) {
    if (last?.nextSibling === mark) marks[marks.length - 1] += mark.textContent;
    else marks.push(mark.textContent ?? "");
    last = mark;
  }
  return marks;
}, [notePath, className]);

// Every text on the card with the contrast to what is behind it, and the place of the card and of its pane.
const readCard = () => page.evaluate(() => {
  const card = document.querySelector(".cm-tooltip-hover");
  if (!card) return null;
  const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
  // The browser turns any way to write a color into red, green, blue and opacity.
  const toRgb = (color: string, below: number[]): number[] => {
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    const [r = 0, g = 0, b = 0, a = 0] = context.getImageData(0, 0, 1, 1).data;
    return [r, g, b].map((value, i) => (value * a + (below[i] ?? 0) * (255 - a)) / 255);
  };
  const readLuminance = (rgb: number[]): number => {
    const [r = 0, g = 0, b = 0] = rgb.map((value) => (value / 255 <= 0.03928 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const readBackground = (el: Element | null): number[] => (el ? toRgb(getComputedStyle(el).backgroundColor, readBackground(el.parentElement)) : [255, 255, 255]);
  const texts: { text: string; contrast: number }[] = [];
  const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const parent = walker.currentNode.parentElement!;
    const text = walker.currentNode.textContent ?? "";
    if (text.trim() === "") continue;
    const background = readBackground(parent);
    const brightness = Number(/brightness\((.*)\)/.exec(getComputedStyle(parent.closest("pre code") ?? parent).filter)?.[1] ?? 1);
    const color = toRgb(getComputedStyle(parent).color, background).map((value) => Math.min(255, value * brightness));
    const [light = 0, dark = 0] = [readLuminance(background), readLuminance(color)].sort((a, b) => b - a);
    texts.push({ text, contrast: (light + 0.05) / (dark + 0.05) });
  }
  const toBox = ({ left, top, right, bottom }: DOMRect) => ({ left, top, right, bottom });
  const code = [...card.querySelectorAll("pre, pre span")].map((el) => getComputedStyle(el).color);
  // The bar beside a finding, the lines and the inline code of the documentation, and the markers of its list items and how far they are moved in.
  const bar = [...card.querySelectorAll(".code-extension-hover-message")].map((el) => getComputedStyle(el).borderLeftColor).join();
  const counts = ["hr", ":not(pre) > code"].map((selector) => card.querySelectorAll(selector).length);
  const items = [...card.querySelectorAll(".code-extension-hover-item")].map((el) => ({ marker: getComputedStyle(el, "::before").content, indent: parseFloat(getComputedStyle(el).marginLeft) }));
  return { text: card.textContent ?? "", texts, code, bar, counts, items, scrollTop: card.querySelector(".code-extension-hover")!.scrollTop, card: toBox(card.getBoundingClientRect()), pane: toBox(card.closest(".workspace-leaf")!.getBoundingClientRect()) };
});

// The left half of the second letter of a word, or the right half of the letter that is letterCount from its start. With 0, a place just before the word.
const readPlace = (notePath: string, word: string, letterCount?: number): Promise<{ x: number; y: number }> => page.evaluate(([note, text, count]: [string, string, number | undefined]) => {
  const view = window.editors.get(note)!;
  const at = view.state.doc.toString().indexOf(text);
  const pos = at + (count ?? 1);
  let coords = view.coordsAtPos(pos)!;
  if (coords.bottom > window.innerHeight - 20 || coords.top < 20) {
    view.scrollDOM.scrollTop += coords.top - window.innerHeight / 2;
    coords = view.coordsAtPos(pos)!;
  }
  return { x: coords.left + (count === undefined ? 2 : -2), y: (coords.top + coords.bottom) / 2 };
}, [notePath, word, letterCount]);

async function hover(notePath: string, word: string, pattern: RegExp, letterCount?: number) {
  const { x, y } = await readPlace(notePath, word, letterCount);
  await page.mouse.move(x, y);
  const card = await retryUntil(readCard, (found) => pattern.test(found?.text ?? ""));
  assert.match(card?.text ?? "", pattern, `the card of ${word}`);
  const { card: box, pane } = card!;
  assert(box.left >= pane.left && box.right <= pane.right && box.top >= pane.top && box.bottom <= pane.bottom, `the card of ${word} is inside its pane: ${JSON.stringify({ box, pane })}`);
  for (const { text, contrast } of card!.texts) assert(contrast >= 4.5, `"${text}" has a contrast of ${contrast.toFixed(2)}`);
  return card!;
}

async function hideCard(): Promise<void> {
  await page.mouse.move(1430, 890);
  assert.equal(await retryUntil(readCard, (card) => card === null), null, "the card goes away with the mouse");
}

const readColors = (): Promise<string[]> => page.evaluate(() => [...window.editors.get("wide.md")!.dom.querySelectorAll(".code-extension-token")].map((token) => {
  const { color, fontWeight, fontStyle, textDecorationLine } = getComputedStyle(token);
  return [token.textContent, color, fontWeight, fontStyle, textDecorationLine].join(" ");
}));

async function verifyCodeBlockHeaders(): Promise<void> {
  const longComment = "# We assume that some node may not show up in graph if it is not a dependency of any other node";
  const livePreviewDoc = [
    "Topological sort note.",
    "",
    "```python",
    longComment,
    "def topological_sort_no_cycle(graph: dict[int, list[int]], n: int) -> list[int]:",
    "    sequence = []",
    "    return sequence",
    "```",
    "",
    "```",
    "Plain fenced block line extending across the top right corner of the box to check SVG flair",
    "```",
    "",
    "```json",
    '{"note": "a long first line value in a non-runnable block to verify flair clearance"}',
    "```",
    "",
    '```python title="very_long_filename_to_check_right_padding_wrap_against_run_button_in_narrow_view.py"',
    "x = 1",
    "```",
    "",
    "- ```python",
    "  y = 2",
    "  ```",
    "",
    "> ```python",
    "> z = 3",
    "> ```",
  ].join("\n");

  const readingBlocks = [
    {
      language: "python",
      code: `${longComment}\ndef topological_sort_no_cycle(graph: dict[int, list[int]], n: int) -> list[int]:\n    return []`,
    },
    {
      language: "python",
      title: "topological_sort.py",
      code: `${longComment}\ndef dfs(node: int) -> None:\n    pass`,
    },
    {
      language: "json",
      code: '{"note": "a long first line value in reading view without a run button"}',
    },
    {
      language: "output",
      code: "[0, 1, 2]",
    },
  ];

  for (const theme of ["light", "dark"]) {
    await page.evaluate(
      ([name, doc, blocks]: [string, string, typeof readingBlocks]) => {
        document.body.className = `theme-${name} mod-macos`;
        document.querySelector("#header-test-root")?.remove();
        const root = document.createElement("div");
        root.id = "header-test-root";
        root.style.cssText = "position:fixed;inset:0;z-index:9999;display:flex;gap:24px;padding:24px;overflow:auto;background:var(--background-primary);";

        const liveHost = document.createElement("div");
        liveHost.className = "markdown-source-view cm-s-obsidian mod-cm6 is-live-preview";
        liveHost.id = "header-live";
        liveHost.style.cssText = "width:760px;flex:none;";

        const numberedHost = document.createElement("div");
        numberedHost.className = "markdown-source-view cm-s-obsidian mod-cm6 is-live-preview";
        numberedHost.id = "header-numbered";
        numberedHost.style.cssText = "width:760px;flex:none;display:none;";

        const readingHost = document.createElement("div");
        readingHost.id = "header-reading";
        readingHost.style.cssText = "width:600px;flex:none;";

        root.append(liveHost, numberedHost, readingHost);
        document.body.appendChild(root);

        window.createHeaderPreview(liveHost, doc, "header-live.md");
        window.createHeaderPreview(numberedHost, doc, "header-numbered.md", { showLineNumbers: true });
        window.createReadingPreview(readingHost, blocks);
      },
      [theme, livePreviewDoc, readingBlocks],
    );

    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

    // 1. Live Preview default state (cursor at line 0, outside every code block).
    const liveMetrics = await page.evaluate(() => {
      const readBox = (el: Element) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      const lines = [...document.querySelectorAll("#header-live .cm-line")];
      const begins = lines.map((el, i) => ({ el, i })).filter(({ el }) => el.classList.contains("HyperMD-codeblock-begin"));
      return begins.map(({ el, i }) => {
        const flair = el.querySelector(".code-block-flair");
        const run = el.querySelector("button.code-extension-run");
        const firstCode = lines[i + 1]!;
        return {
          begin: readBox(el),
          firstCode: readBox(firstCode),
          flair: flair ? { ...readBox(flair), hasSvg: Boolean(flair.querySelector("svg")) } : null,
          run: run ? readBox(run) : null,
        };
      });
    });

    assert.equal(liveMetrics.length, 6, `${theme}: all 6 Live Preview blocks rendered`);

    const pyBlock = liveMetrics[0]!;
    assert(pyBlock.flair && pyBlock.run, `${theme}: Python block shows flair and run button`);
    assert(pyBlock.flair.top >= pyBlock.begin.top, `${theme}: Python flair stays inside header top`);
    assert(pyBlock.run.top >= pyBlock.begin.top, `${theme}: Python run stays inside header top`);
    assert(pyBlock.firstCode.top - pyBlock.flair.bottom >= 4, `${theme}: Python flair clears first code line (${pyBlock.firstCode.top - pyBlock.flair.bottom}px)`);
    assert(pyBlock.firstCode.top - pyBlock.run.bottom >= 4, `${theme}: Python run clears first code line (${pyBlock.firstCode.top - pyBlock.run.bottom}px)`);
    assert(pyBlock.run.left - pyBlock.flair.right >= 2, `${theme}: Python flair and run do not overlap horizontally (${pyBlock.run.left - pyBlock.flair.right}px)`);
    const pyFlairMid = (pyBlock.flair.top + pyBlock.flair.bottom) / 2;
    const pyRunMid = (pyBlock.run.top + pyBlock.run.bottom) / 2;
    assert(Math.abs(pyFlairMid - pyRunMid) <= 1, `${theme}: Python flair and run align vertically (diff ${Math.abs(pyFlairMid - pyRunMid).toFixed(2)}px)`);

    const svgBlock = liveMetrics[1]!;
    assert(svgBlock.flair && svgBlock.flair.hasSvg, `${theme}: no-language block renders SVG flair`);
    assert(Math.abs(svgBlock.flair.width - 24) <= 1 && Math.abs(svgBlock.flair.height - 24) <= 1, `${theme}: SVG flair is 24x24 (${svgBlock.flair.width}x${svgBlock.flair.height})`);
    assert(svgBlock.firstCode.top - svgBlock.flair.bottom >= 4, `${theme}: SVG flair clears first code line`);

    const jsonBlock = liveMetrics[2]!;
    assert(jsonBlock.flair && !jsonBlock.run, `${theme}: JSON block renders flair without run button`);
    assert(jsonBlock.firstCode.top - jsonBlock.flair.bottom >= 4, `${theme}: JSON flair clears first code line`);

    for (const [label, block] of [["list", liveMetrics[4]!], ["quote", liveMetrics[5]!]] as const) {
      assert(block.flair && block.run, `${theme}: ${label} block renders flair and run`);
      assert(block.firstCode.top - block.flair.bottom >= 4, `${theme}: ${label} flair clears first code line`);
      assert(block.firstCode.top - block.run.bottom >= 4, `${theme}: ${label} run clears first code line`);
    }

    if (screenshotFolder) await page.screenshot({ path: path.join(screenshotFolder, `${theme}-header-live.png`) });

    // 2. Hover the Python flair to trigger the Copy icon swap and hover pill.
    await page.mouse.move((pyBlock.flair.left + pyBlock.flair.right) / 2, (pyBlock.flair.top + pyBlock.flair.bottom) / 2);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    const hoveredFlair = await page.evaluate(() => {
      const begin = document.querySelector("#header-live .cm-line.HyperMD-codeblock-begin")!;
      const flair = begin.querySelector(".code-block-flair")!;
      const firstCode = begin.nextElementSibling!;
      const readBox = (el: Element) => {
        const r = el.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom };
      };
      return {
        flair: readBox(flair),
        firstCode: readBox(firstCode),
        bg: getComputedStyle(flair).backgroundColor,
        afterContent: getComputedStyle(flair, "::after").content,
      };
    });
    assert(hoveredFlair.firstCode.top - hoveredFlair.flair.bottom >= 4, `${theme}: hovered flair clears first code line`);
    assert(hoveredFlair.bg !== "rgba(0, 0, 0, 0)", `${theme}: hovered flair shows background pill`);
    assert(hoveredFlair.afterContent !== "none", `${theme}: hovered text flair swaps to copy icon`);
    if (screenshotFolder) await page.screenshot({ path: path.join(screenshotFolder, `${theme}-header-hover.png`) });

    // 3. Move cursor inside the first Python block and the long-fence Python block.
    await page.mouse.move(10, 10);
    const beginHeightOutside = pyBlock.begin.height;
    const insideMetrics = await page.evaluate(() => {
      const view = window.editors.get("header-live.md")!;
      const firstCodePos = view.state.doc.line(4).from;
      view.dispatch({ selection: { anchor: firstCodePos } });
      const lines = [...document.querySelectorAll("#header-live .cm-line")];
      const pyBegin = lines.find((el) => el.classList.contains("HyperMD-codeblock-begin"))!;
      const pyFirstCode = pyBegin.nextElementSibling!;
      const pyRun = pyBegin.querySelector("button.code-extension-run")!;
      const readBox = (el: Element) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, height: r.height };
      };
      const firstResult = {
        begin: readBox(pyBegin),
        firstCode: readBox(pyFirstCode),
        run: readBox(pyRun),
        hasFlair: Boolean(pyBegin.querySelector(".code-block-flair")),
      };

      const longFenceLineIndex = view.state.doc.toString().split("\n").findIndex((l) => l.includes("very_long_filename"));
      view.dispatch({ selection: { anchor: view.state.doc.line(longFenceLineIndex + 1).from } });
      const updatedBegins = [...document.querySelectorAll("#header-live .cm-line.HyperMD-codeblock-begin")];
      const longBegin = updatedBegins[3]!;
      const longRun = longBegin.querySelector("button.code-extension-run")!;
      const range = document.createRange();
      const firstText = [...longBegin.childNodes].find((n) => n.nodeType === Node.TEXT_NODE || (n instanceof HTMLElement && !n.matches("button")))!;
      range.selectNodeContents(firstText);
      const textRects = [...range.getClientRects()].map((r) => ({ right: r.right }));
      return { firstResult, longRun: readBox(longRun), textRects, longPaddingEnd: parseFloat(getComputedStyle(longBegin).paddingInlineEnd) };
    });
    assert.equal(insideMetrics.firstResult.hasFlair, false, `${theme}: cursor inside block hides flair`);
    assert(Math.abs(insideMetrics.firstResult.begin.height - beginHeightOutside) <= 1, `${theme}: no vertical header jump when entering block (${beginHeightOutside} vs ${insideMetrics.firstResult.begin.height})`);
    assert(insideMetrics.firstResult.firstCode.top - insideMetrics.firstResult.run.bottom >= 4, `${theme}: run clears first code line when cursor inside`);
    assert(insideMetrics.longPaddingEnd >= 36, `${theme}: long fence reserves right padding for run button (${insideMetrics.longPaddingEnd}px)`);
    assert(insideMetrics.textRects.length > 0, `${theme}: long fence renders visible text`);
    for (const rect of insideMetrics.textRects) {
      assert(rect.right <= insideMetrics.longRun.left, `${theme}: long fence text clears run button (${rect.right} <= ${insideMetrics.longRun.left})`);
    }
    if (screenshotFolder) await page.screenshot({ path: path.join(screenshotFolder, `${theme}-header-inside.png`) });

    // 4. Verify line-numbered Live Preview clears header too.
    const numberedClearance = await page.evaluate(async () => {
      const host = document.querySelector<HTMLElement>("#header-numbered")!;
      host.style.display = "block";
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const begin = host.querySelector(".cm-line.HyperMD-codeblock-begin")!;
      const flair = begin.querySelector(".code-block-flair")!;
      const firstCode = begin.nextElementSibling!;
      const clearance = firstCode.getBoundingClientRect().top - flair.getBoundingClientRect().bottom;
      host.style.display = "none";
      return clearance;
    });
    assert(numberedClearance >= 4, `${theme}: line-numbered block flair clears first code line (${numberedClearance}px)`);

    // 5. Reading View checks (unhovered, hovered, titled, non-runnable, saved output).
    const unhoveredReading = await page.evaluate(() => {
      const pre = document.querySelector("#header-reading .markdown-rendered pre")!;
      const copy = pre.querySelector("button.copy-code-button")!;
      const run = pre.querySelector("button.code-extension-run")!;
      const saved = document.querySelector("#header-reading pre.code-extension-saved-output")!;
      return {
        copyDisplay: getComputedStyle(copy).display,
        runOpacity: getComputedStyle(run).opacity,
        savedPaddingTop: parseFloat(getComputedStyle(saved).paddingTop),
      };
    });
    assert.equal(unhoveredReading.copyDisplay, "none", `${theme}: Reading View hides copy button when unhovered`);
    assert.equal(unhoveredReading.runOpacity, "0", `${theme}: Reading View hides run button when unhovered`);
    assert(unhoveredReading.savedPaddingTop < 10, `${theme}: saved output keeps compact paddingTop (${unhoveredReading.savedPaddingTop}px)`);

    // Hover first Reading View code block.
    const firstPrePos = await page.evaluate(() => {
      const r = document.querySelector("#header-reading .markdown-rendered pre")!.getBoundingClientRect();
      return { x: r.left + 40, y: r.top + 20 };
    });
    await page.mouse.move(firstPrePos.x, firstPrePos.y);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    const hoveredReading = await page.evaluate(() => {
      const readBox = (el: Element) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      const pre = document.querySelector("#header-reading .markdown-rendered pre")!;
      const code = pre.querySelector("code")!;
      const copy = pre.querySelector("button.copy-code-button")!;
      const run = pre.querySelector("button.code-extension-run")!;
      return { code: readBox(code), copy: readBox(copy), run: readBox(run) };
    });
    assert(Math.abs(hoveredReading.copy.width - 24) <= 1 && Math.abs(hoveredReading.copy.height - 24) <= 1, `${theme}: Reading copy button is 24x24 (${hoveredReading.copy.width}x${hoveredReading.copy.height})`);
    assert(Math.abs(hoveredReading.run.width - 24) <= 1 && Math.abs(hoveredReading.run.height - 24) <= 1, `${theme}: Reading run button is 24x24 (${hoveredReading.run.width}x${hoveredReading.run.height})`);
    assert(hoveredReading.code.top - hoveredReading.copy.bottom >= 4, `${theme}: Reading copy clears code (${hoveredReading.code.top - hoveredReading.copy.bottom}px)`);
    assert(hoveredReading.code.top - hoveredReading.run.bottom >= 4, `${theme}: Reading run clears code (${hoveredReading.code.top - hoveredReading.run.bottom}px)`);
    assert(hoveredReading.run.left - hoveredReading.copy.right >= 2, `${theme}: Reading copy and run do not overlap (${hoveredReading.run.left - hoveredReading.copy.right}px)`);
    const readCopyMid = (hoveredReading.copy.top + hoveredReading.copy.bottom) / 2;
    const readRunMid = (hoveredReading.run.top + hoveredReading.run.bottom) / 2;
    assert(Math.abs(readCopyMid - readRunMid) <= 1, `${theme}: Reading copy and run align vertically`);
    if (screenshotFolder) await page.screenshot({ path: path.join(screenshotFolder, `${theme}-header-reading.png`) });

    // Hover titled Reading View code block.
    const titledPrePos = await page.evaluate(() => {
      const pres = document.querySelectorAll("#header-reading .markdown-rendered pre");
      const r = pres[1]!.getBoundingClientRect();
      return { x: r.left + 40, y: r.top + 20 };
    });
    await page.mouse.move(titledPrePos.x, titledPrePos.y);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    const titledReading = await page.evaluate(() => {
      const readBox = (el: Element) => {
        const r = el.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom };
      };
      const pre = document.querySelectorAll("#header-reading .markdown-rendered pre")[1]!;
      const title = pre.querySelector(".code-extension-title")!;
      const code = pre.querySelector("code")!;
      const copy = pre.querySelector("button.copy-code-button")!;
      const run = pre.querySelector("button.code-extension-run")!;
      return {
        pre: readBox(pre),
        title: readBox(title),
        titlePaddingEnd: parseFloat(getComputedStyle(title).paddingInlineEnd),
        code: readBox(code),
        copy: readBox(copy),
        run: readBox(run),
      };
    });
    assert(titledReading.title.top >= titledReading.pre.top, `${theme}: titled block title stays inside header`);
    assert(titledReading.title.bottom <= titledReading.code.top, `${theme}: titled block title sits above code`);
    assert(titledReading.code.top - titledReading.copy.bottom >= 4, `${theme}: titled block copy clears code`);
    assert(titledReading.code.top - titledReading.run.bottom >= 4, `${theme}: titled block run clears code`);
    assert(titledReading.titlePaddingEnd >= 60, `${theme}: titled block reserves right padding for buttons (${titledReading.titlePaddingEnd}px)`);
    if (screenshotFolder) await page.screenshot({ path: path.join(screenshotFolder, `${theme}-header-reading-titled.png`) });

    // Hover non-runnable Reading View JSON block.
    const jsonPrePos = await page.evaluate(() => {
      const pres = document.querySelectorAll("#header-reading .markdown-rendered pre");
      const r = pres[2]!.getBoundingClientRect();
      return { x: r.left + 40, y: r.top + 20 };
    });
    await page.mouse.move(jsonPrePos.x, jsonPrePos.y);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    const jsonReading = await page.evaluate(() => {
      const readBox = (el: Element) => {
        const r = el.getBoundingClientRect();
        return { right: r.right, top: r.top, bottom: r.bottom };
      };
      const pre = document.querySelectorAll("#header-reading .markdown-rendered pre")[2]!;
      const code = pre.querySelector("code")!;
      const copy = pre.querySelector("button.copy-code-button")!;
      return {
        pre: readBox(pre),
        code: readBox(code),
        copy: readBox(copy),
        hasRun: Boolean(pre.querySelector("button.code-extension-run")),
      };
    });
    assert.equal(jsonReading.hasRun, false, `${theme}: non-runnable Reading block omits run button`);
    assert(jsonReading.pre.right - jsonReading.copy.right <= 12, `${theme}: non-runnable Reading copy stays at top-right corner`);
    assert(jsonReading.code.top - jsonReading.copy.bottom >= 4, `${theme}: non-runnable Reading copy clears code`);

    await page.evaluate(() => {
      window.editors.get("header-live.md")?.destroy();
      window.editors.delete("header-live.md");
      window.editors.get("header-numbered.md")?.destroy();
      window.editors.delete("header-numbered.md");
      document.querySelector("#header-test-root")?.remove();
    });
  }
}

try {
  await page.setContent(createObsidianLeafHtml([{ id: "wide", width: "1040px" }, { id: "narrow", width: "400px" }], "light"));
  await page.addStyleTag({ content: readObsidianStyles() });
  await page.addStyleTag({ content: readFileSync(new URL("../../src/styles.css", import.meta.url), "utf8") });
  await page.addStyleTag({ content: ".markdown-source-view.mod-cm6 .cm-editor { height: 100%; } .markdown-source-view.mod-cm6 .cm-content { padding: 32px; }" });
  const toNote = ({ id, text }: { id: string; text: string }) => servers.createNote(text, id);
  await page.exposeFunction("updateNoteInNode", async (note: { id: string; text: string }) => {
    servers.service.updateNote(toNote(note));
    await sendFindings(note.id);
  });
  await page.exposeFunction("removeNoteInNode", (id: string) => servers.service.removeNote(id));
  await page.exposeFunction("readHoverInNode", (note: { id: string; text: string }, position: Position) => servers.service.readHover(toNote(note), position));
  await page.addScriptTag({ content: script.text });
  await page.evaluate((notes: Record<string, string>) => {
    for (const [notePath, text] of Object.entries(notes)) window.createEditor(document.querySelector(`#${notePath.split(".")[0]}`)!, notePath, text);
  }, NOTES);

  // Colors before the servers have answered, to compare with later.
  const colors = await retryUntil(readColors, (found) => found.length > 40);
  assert(colors.length > 40, `the code has its colors: ${colors.length}`);
  assert.deepEqual(await retryUntil(() => readMarks("wide.md", "code-extension-unknown"), (marks) => marks.length === 4), ["cudaMaloc", "push_bak", "strng", "area"]);
  assert.deepEqual(await retryUntil(() => readMarks("wide.md", "code-extension-error"), (marks) => marks.length === 5), ["cudaMaloc", "count", "push_bak", "strng", "area"]);
  assert.deepEqual(await retryUntil(() => readMarks("wide.md", "code-extension-warning"), (marks) => marks.length === 2), ["unused", "os"]);
  assert.deepEqual(await retryUntil(() => readMarks("narrow.md", "code-extension-unknown"), (marks) => marks.length === 1), ["logg"]);
  assert.deepEqual(await retryUntil(() => readMarks("narrow.md", "code-extension-error"), (marks) => marks.length === 3), ["logg", "1", " "], "a missing semicolon is marked on the character behind its place, or on the one before it at the end of a line");
  assert.deepEqual(await readColors(), colors, "marks leave the colors alone");

  for (const theme of ["light", "dark"]) {
    await page.evaluate((name: string) => (document.body.className = `theme-${name} mod-macos`), theme);
    const looks: { backgroundImage: string; backgroundSize: string; backgroundRepeat: string; backgroundPosition: string; backgroundColor: string }[] = await page.evaluate(() => [".code-extension-error:not(.code-extension-unknown)", ".code-extension-warning", ".code-extension-unknown"].map((selector) => {
      const { backgroundImage, backgroundSize, backgroundRepeat, backgroundPosition, backgroundColor, boxShadow } = getComputedStyle(document.querySelector(selector)!);
      return { backgroundImage, backgroundSize, backgroundRepeat, backgroundPosition, backgroundColor, boxShadow };
    }));
    assert.equal(new Set(looks.map((look) => JSON.stringify(look))).size, 3, "an error, a warning and an unknown name look different");
    for (const { backgroundImage, backgroundSize, backgroundRepeat, backgroundPosition } of looks) {
      assert.match(backgroundImage, /gradient/, "every mark has a wave");
      assert.match(backgroundSize, /^[1-9]\S* [1-9]/, "the wave has a size");
      assert.match(backgroundRepeat, /^repeat-x\b/, "the wave does not cover the word");
      assert.match(backgroundPosition, /^\S+ 100%/, "the wave is below the word");
    }
    assert.deepEqual(looks.map(({ backgroundColor }) => backgroundColor === "rgba(0, 0, 0, 0)"), [true, true, false], "only an unknown name has a background");

    const { code, counts, items } = await hover("wide.md", "cudaMalloc(", /cudaError_t cudaMalloc\(void \*\*devPtr, size_t size\).*cuda_runtime/s);
    const { card: atEdge } = await hover("wide.md", "printf(", /int printf\(const char \*/);
    assert(atEdge.right - atEdge.left > 300, "a card near the edge of a pane moves to the left and is not squeezed");
    assert.equal(code[0], await page.evaluate(() => getComputedStyle(document.querySelector(".HyperMD-codeblock")!).color), "code on a card has the colors of the theme");
    assert(new Set(code).size > 3, "code on a card is highlighted");
    assert(Math.min(...counts) > 0 && items.length > 0, `the documentation has its lines, names and lists: ${JSON.stringify({ counts, items })}`);
    if (screenshotFolder) await page.screenshot({ path: path.join(screenshotFolder, `${theme}-signature.png`) });
    await hideCard();
    const { bar: errorBar } = await hover("wide.md", "cudaMaloc(", /cudaMaloc'; did you mean 'cudaMalloc'|undeclared identifier 'cudaMaloc'/);
    if (screenshotFolder) await page.screenshot({ path: path.join(screenshotFolder, `${theme}-unknown.png`) });
    await hideCard();
    const { bar: warningBar } = await hover("wide.md", "unused", /Unused variable 'unused'/);
    assert(errorBar !== "" && warningBar !== "" && errorBar !== warningBar, "a warning on a card looks different from an error");
    await hideCard();
    await hover("wide.md", "blockIdx", /__cuda_builtin_blockIdx_t/);
    const end = await readPlace("wide.md", "blockIdx", "blockIdx".length);
    await page.mouse.move(end.x, end.y);
    assert(await readCard(), "the card stays while the mouse moves along the name");
    await hideCard();
    await hover("wide.md", "half(", /int half\(int n\)/, "half".length);
    await hideCard();
    await hover("wide.md", "sqrt", /def sqrt\(.*float.*square root/s);
    await hideCard();
    const { card: inNarrow, pane } = await hover("narrow.md", "map(", /Array<number>\.map<number>.*@param callbackfn: /s);
    assert(inNarrow.right - inNarrow.left < pane.right - pane.left - 10, "a card leaves a margin in a narrow pane");
    if (screenshotFolder) await page.screenshot({ path: path.join(screenshotFolder, `${theme}-narrow.png`) });
    await hideCard();
    const { items: [first, inner, second] } = await hover("narrow.md", "round(", /Rounds\./);
    assert.deepEqual([first?.marker, inner?.marker, second?.marker], ['"1."', '"\u2022"', '"2."'], "the items of a list have their numbers and bullets");
    assert(first!.indent > 0 && inner!.indent > first!.indent && second!.indent === first!.indent, "an inner item is further in than the others");
    await hideCard();
    const prose = await readPlace("wide.md", "launch");
    await page.mouse.move(prose.x, prose.y);
    await page.waitForTimeout(500);
    assert.equal(await readCard(), null, "prose has no card");
  }

  await page.evaluate(() => {
    const view = window.editors.get("wide.md")!;
    const from = view.state.doc.toString().indexOf("cudaMaloc(");
    view.dispatch({ changes: { from, to: from + "cudaMaloc".length, insert: "cudaMalloc" } });
  });
  assert.deepEqual(await retryUntil(() => readMarks("wide.md", "code-extension-unknown"), (marks) => marks.length === 3), ["push_bak", "strng", "area"], "a corrected name loses its mark");

  await hover("wide.md", "cudaMemcpy(", /Copies data between host and device/);
  const { card } = (await readCard())!;
  await page.mouse.move((card.left + card.right) / 2, (card.top + card.bottom) / 2);
  await page.mouse.wheel(0, 100);
  assert((await retryUntil(readCard, (found) => (found?.scrollTop ?? 0) > 0))!.scrollTop > 0, "a long card scrolls");
  await page.evaluate(() => window.editors.get("wide.md")!.dispatch({ changes: { from: 0, insert: "# New\n" } }));
  assert.equal(await retryUntil(readCard, (found) => found === null), null, "an edit closes the card");

  const marksAfterEdit = await page.evaluate(() => {
    const view = window.editors.get("narrow.md")!;
    const readUnknown = () => [...view.dom.querySelectorAll(".code-extension-unknown")].map((mark) => mark.textContent);
    view.dispatch({ changes: { from: 0, insert: "A line above.\n\n" } });
    const moved = readUnknown();
    // The servers may answer for the text before the edit only now.
    window.showFindings("narrow.md", [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, severity: "error", isUnknownName: true, message: "", code: "" }]);
    return { moved, afterOldAnswer: readUnknown() };
  });
  assert.deepEqual(marksAfterEdit, { moved: ["logg"], afterOldAnswer: ["logg"] }, "marks move with the text, and an answer about an older text is not shown");
  assert.deepEqual(await retryUntil(() => page.evaluate(() => window.openNotes.has("narrow.md")), Boolean), true);

  // In reading view the editor is there, but hidden.
  await page.evaluate(async () => {
    const parent = document.body.appendChild(document.createElement("div"));
    parent.id = "hidden";
    parent.className = "workspace-leaf";
    // CodeMirror does not measure what is outside of the window. The mouse waits on the right.
    parent.style.cssText = "display: none; position: fixed; left: 0; bottom: 0; width: 500px; height: 200px";
    window.createEditor(parent, "hidden.md", "```c\nsize = 1;\n```");
    window.createEditor(document.body, "narrow.md", window.editors.get("narrow.md")!.state.doc.toString(), "second pane");
    await new Promise((resolve) => setTimeout(resolve, 100));
  });
  assert.deepEqual(await page.evaluate(() => [...window.openNotes].sort()), ["narrow.md", "wide.md"], "a hidden editor is not checked");
  await page.evaluate(() => (document.querySelector<HTMLElement>("#hidden")!.style.display = ""));
  assert(await retryUntil(() => page.evaluate(() => window.openNotes.has("hidden.md")), Boolean), "an editor is checked once it is shown");
  await page.evaluate(async () => {
    document.querySelector<HTMLElement>("#hidden")!.style.display = "none";
    window.editors.get("second pane")!.destroy();
    window.hold = { paths: [], released: Promise.resolve(), release: () => undefined };
    window.recheck("hidden.md");
    // The page has to be drawn once without the editor, or it was never hidden.
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  assert.equal(await page.evaluate(() => window.hold!.paths.includes("hidden.md")), false, "a hidden editor is not checked again");
  await page.evaluate(() => (document.querySelector<HTMLElement>("#hidden")!.style.display = ""));
  assert(await retryUntil(() => page.evaluate(() => window.hold!.paths.includes("hidden.md")), Boolean), "but once it is shown");
  await hover("hidden.md", "size", /undeclared identifier 'size'/, 0);
  await hideCard();
  await page.evaluate(() => (document.querySelector<HTMLElement>("#hidden")!.style.display = "none"));
  assert(await page.evaluate(() => window.openNotes.has("narrow.md")), "a note stays open as long as one pane shows it");

  assert.deepEqual(await retryUntil(() => readMarks("narrow.md", "code-extension-unknown"), (marks) => marks.join() === "logg"), ["logg"]);
  const onRefresh = await page.evaluate(() => {
    const view = window.editors.get("narrow.md")!;
    const hold = (window.hold = { paths: [], released: Promise.resolve(), release: () => undefined });
    view.dispatch({ changes: { from: view.state.doc.length, insert: "\n" } });
    window.recheck("narrow.md");
    const checksWhileTyping = hold.paths.length;
    window.refresh();
    window.hold = undefined;
    return { checksWhileTyping, marks: view.dom.querySelectorAll(".code-extension-unknown").length, notes: [...window.openNotes], checks: hold.paths.sort() };
  });
  assert.deepEqual(onRefresh, { checksWhileTyping: 0, marks: 0, notes: [], checks: ["narrow.md", "wide.md"] }, "a new service starts without the marks and notes of the old one, and gets every note in sight");
  assert.deepEqual(await retryUntil(() => readMarks("narrow.md", "code-extension-unknown"), (marks) => marks.join() === "logg"), ["logg"]);

  await page.evaluate(async () => {
    const updateNoteInNode = window.updateNoteInNode;
    // The service says nothing more about a text that it has checked already.
    window.updateNoteInNode = async () => undefined;
    window.createEditor(document.body, "narrow.md", window.editors.get("narrow.md")!.state.doc.toString(), "third pane");
    await new Promise((resolve) => setTimeout(resolve, 100));
    window.updateNoteInNode = updateNoteInNode;
  });
  assert.deepEqual(await readMarks("third pane", "code-extension-unknown"), ["logg"], "a second pane gets the marks of the first one");
  await page.evaluate(() => {
    window.editors.get("third pane")!.destroy();
    window.hold = { paths: [], released: Promise.resolve(), release: () => undefined };
    for (const letter of "abc") window.editors.get("wide.md")!.dispatch({ changes: { from: 0, insert: letter } });
  });
  await page.waitForFunction(() => window.hold!.paths.includes("wide.md"));
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve)));
  assert.deepEqual(await page.evaluate(() => window.hold!.paths.filter((notePath) => notePath === "wide.md")), ["wide.md"], "letters that are typed without a pause are checked once");

  await page.evaluate(() => {
    let release = () => undefined as void;
    const released = new Promise<void>((resolve) => (release = resolve));
    window.hold = { paths: [], released, release };
  });
  await page.evaluate(async () => {
    window.createCellEditor(document.body, "narrow.md", "a cell");
    await new Promise((resolve) => setTimeout(resolve));
  });
  assert.equal(await page.evaluate(() => window.hold!.paths.length), 0, "the text of a table cell is not taken for that of its note");
  await page.evaluate(() => window.recheck("narrow.md"));
  assert.equal(await page.evaluate(() => window.hold!.paths.length), 1, "a note is checked again with the same text");
  const place = await readPlace("narrow.md", "map(");
  await page.mouse.move(place.x, place.y);
  await page.waitForFunction(() => window.hold!.paths.length > 1);
  await page.evaluate(async () => {
    window.editors.forEach((view) => view.destroy());
    window.hold!.release();
    await window.hold!.released;
    await new Promise((resolve) => setTimeout(resolve));
  });
  assert.deepEqual(await page.evaluate(() => [...window.openNotes]), [], "a hover that was being prepared does not bring a closed note back");
  assert.deepEqual(await retryUntil(() => servers.service.getFindings("wide.md"), (findings) => findings.length === 0), [], "a closed note is forgotten");

  await verifyCodeBlockHeaders();
  assert.deepEqual(errors, []);
  console.log("The editor test passed.");
} finally {
  // The servers first, because their findings go to the page.
  await servers.stop();
  await browser.close();
}
