// Verifies dropdown-blocks in headless Chrome with Obsidian's own style sheet, real Live Preview mechanics, and sibling code-extension styles.
// Usage: PLAYWRIGHT_CORE=<folder of playwright-core> npm run test:editor [folder for screenshots]
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { createObsidianLeafHtml, loadPlaywright, readObsidianStyles } from "../../../test-harness/asar.ts";

const screenshotFolder = process.argv[2];
const { chromium } = await loadPlaywright();

const FIXTURE = [
  "### Sample Notes",
  "*How did you handle a technical disagreement on a team?*%%dropdown%%",
  "#teamwork #architecture",
  "**Context:** Two services diverged on a shared queue schema during a release window.",
  "**Action:**",
  "- First bullet explaining the migration plan with enough detail to wrap naturally across multiple lines in the editor pane.",
  "  - Nested detail bullet checking level-two list indentation inside the dropdown body.",
  "1. Ordered step verifying numbered list indentation.",
  "- [ ] Task checkbox item inside the dropdown body.",
  "```python",
  "def merge_schema(left: dict, right: dict) -> dict:",
  "    return {**left, **right}",
  "```",
  "*Nested follow-up detail*%%dropdown%%",
  "Inner nested note line.",
  "%%/dropdown%%",
  "**Result:** Shipped on schedule with zero downtime.",
  "%%/dropdown%%",
  "",
  "%%dropdown%%",
  "Body of an untitled dropdown.",
  "%%/dropdown%%",
  "",
  "Plain standalone question to convert via menu.",
].join("\n");

const {
  outputFiles: [script],
} = await build({
  entryPoints: [fileURLToPath(new URL("page.ts", import.meta.url))],
  bundle: true,
  write: false,
  format: "iife",
  target: "es2022",
  nodePaths: [fileURLToPath(new URL("../../node_modules", import.meta.url))],
  alias: { obsidian: fileURLToPath(new URL("../../../test-harness/obsidian.ts", import.meta.url)) },
  logLevel: "error",
});
assert(script);

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
const errors: string[] = [];
page.on("pageerror", (error: Error) => errors.push(String(error)));
page.on("console", (message: { type(): string; text(): string }) => {
  if (message.type() === "error") errors.push(message.text());
});

async function waitFrames(): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

function parseAlpha(color: string): number {
  const slash = /\/\s*([\d.]+)\s*\)/.exec(color);
  if (slash?.[1] !== undefined) return Number(slash[1]);
  const rgba = /rgba?\([^,]+,[^,]+,[^,]+(?:,\s*([\d.]+))?\)/.exec(color);
  if (!rgba) return 0;
  return rgba[1] === undefined ? 1 : Number(rgba[1]);
}

try {
  await page.setContent(createObsidianLeafHtml([{ id: "main", width: "100%" }], "light"));
  await page.addStyleTag({ content: readObsidianStyles() });
  await page.addStyleTag({ content: readFileSync(new URL("../../../code-extension/src/styles.css", import.meta.url), "utf8") });
  await page.addStyleTag({ content: readFileSync(new URL("../../styles.css", import.meta.url), "utf8") });
  await page.addStyleTag({
    content: ".markdown-source-view.mod-cm6 .cm-editor { height: 100%; } .markdown-source-view.mod-cm6 .cm-content { max-width: 820px; margin: 0 auto; padding: 32px 48px; }",
  });
  await page.addScriptTag({ content: script.text });
  await page.evaluate((doc: string) => window.createDropdownEditor(document.querySelector("#main")!, "main", doc), FIXTURE);
  await waitFrames();

  // 1. Collapsed by default with no leaked raw markers.
  const initial = await page.evaluate(() => {
    const content = document.querySelector("#main .cm-content")!;
    const text = content.textContent ?? "";
    return {
      hasMarker: text.includes("%%dropdown%%") || text.includes("%%/dropdown%%"),
      hasBody: text.includes("Two services diverged"),
      headerCount: content.querySelectorAll(".dropdown-title-line").length,
      bodyCount: content.querySelectorAll(".dropdown-body-line").length,
    };
  });
  assert.deepEqual(initial, { hasMarker: false, hasBody: false, headerCount: 2, bodyCount: 0 }, "starts collapsed with hidden markers");

  // 2. Empty-title dropdown stays on a single line (no trailing <br> wrap).
  const emptyTitleMetrics = await page.evaluate(() => {
    const headers = [...document.querySelectorAll<HTMLElement>("#main .dropdown-title-line")];
    const normalHeight = headers[0]!.getBoundingClientRect().height;
    const emptyHeight = headers[1]!.getBoundingClientRect().height;
    const placeholderText = headers[1]!.querySelector(".dropdown-placeholder")?.textContent ?? "";
    return { normalHeight, emptyHeight, placeholderText };
  });
  assert(emptyTitleMetrics.placeholderText.length > 0, "empty title shows placeholder widget");
  assert(
    emptyTitleMetrics.emptyHeight < emptyTitleMetrics.normalHeight * 1.8,
    `empty title stays single-line: ${JSON.stringify(emptyTitleMetrics)}`,
  );

  // 3. Hover overview box appears on both title text and chevron (no ignoreEvent dead zone).
  const collapsedHeader = await page.evaluate(() => {
    const header = document.querySelector<HTMLElement>("#main .dropdown-title-line")!;
    const chevron = header.querySelector<HTMLElement>(".dropdown-chevron")!;
    const headerRect = header.getBoundingClientRect();
    const chevronRect = chevron.getBoundingClientRect();
    return {
      titleX: headerRect.left + headerRect.width * 0.45,
      titleY: headerRect.top + headerRect.height * 0.5,
      chevronX: chevronRect.left + chevronRect.width * 0.5,
      chevronY: chevronRect.top + chevronRect.height * 0.5,
      headerTop: headerRect.top,
      headerBottom: headerRect.bottom,
    };
  });
  await page.mouse.move(collapsedHeader.titleX, collapsedHeader.titleY);
  await waitFrames();
  const hoverCollapsed = await page.evaluate(() => {
    const box = document.querySelector<HTMLElement>("#main .dropdown-hover-box");
    if (!box) return null;
    const rect = box.getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, width: rect.width, bg: getComputedStyle(box).backgroundColor };
  });
  assert(hoverCollapsed, "hovering collapsed title shows hover overview box");
  assert(parseAlpha(hoverCollapsed.bg) > 0.02, `hover box has visible fill: ${hoverCollapsed.bg}`);
  if (screenshotFolder) await page.screenshot({ path: path.join(screenshotFolder, "light-collapsed-hover.png") });

  await page.mouse.move(collapsedHeader.chevronX, collapsedHeader.chevronY);
  await waitFrames();
  const hoverChevronCount = await page.evaluate(() => document.querySelectorAll("#main .dropdown-hover-box").length);
  assert.equal(hoverChevronCount, 1, "hovering chevron widget keeps hover overview box alive");

  // 4. Click anywhere on title text expands and immediately formats Live Preview Markdown despite capture-phase mousedown gate.
  await page.mouse.click(collapsedHeader.titleX, collapsedHeader.titleY);
  await waitFrames();
  const expandedState = await page.evaluate(() => {
    const root = document.querySelector("#main")!;
    const bodyLines = [...root.querySelectorAll<HTMLElement>(".dropdown-body-line")];
    const strongTexts = [...root.querySelectorAll(".cm-strong")].map((el) => el.textContent);
    const bodyText = bodyLines.map((el) => el.textContent ?? "").join("\n");
    const listBullets = root.querySelectorAll(".dropdown-body-line .cm-formatting-list-ul .list-bullet").length;
    const rawUnformattedBullets = [...root.querySelectorAll<HTMLElement>(".dropdown-body-line.HyperMD-list-line")]
      .filter((line) => /^\s*-\s/.test(line.textContent ?? "") && !line.querySelector(".list-bullet") && !line.querySelector(".task-list-item-checkbox"))
      .length;
    return {
      bodyCount: bodyLines.length,
      strongTexts,
      hasRawBold: bodyText.includes("**Context:**") || bodyText.includes("**Action:**"),
      rawUnformattedBullets,
      listBullets,
    };
  });
  assert(expandedState.bodyCount >= 10, `dropdown expanded with body lines: ${expandedState.bodyCount}`);
  assert(expandedState.strongTexts.includes("Context:"), `bold rendered immediately on expand: ${JSON.stringify(expandedState.strongTexts)}`);
  assert.equal(expandedState.hasRawBold, false, "no raw ** markers visible after expand");
  assert.equal(expandedState.rawUnformattedBullets, 0, "no unformatted '- ' bullet lines after expand");
  assert(expandedState.listBullets >= 2, `bullets rendered immediately on expand: ${expandedState.listBullets}`);

  // 5. Hovering expanded dropdown frames the entire open section, and inline List-Indent + guide + code-extension stay intact.
  await page.mouse.move(collapsedHeader.titleX, collapsedHeader.titleY);
  await waitFrames();
  const layout = await page.evaluate(() => {
    const root = document.querySelector("#main")!;
    const header = root.querySelector<HTMLElement>(".dropdown-title-line")!;
    const bodyLines = [...root.querySelectorAll<HTMLElement>(".dropdown-body-line")];
    const lastBody = bodyLines[bodyLines.length - 1]!;
    const hoverBox = root.querySelector<HTMLElement>(".dropdown-hover-box")!;
    const guide = root.querySelector<HTMLElement>(".dropdown-guide-line")!;
    const listLines = [...root.querySelectorAll<HTMLElement>(".dropdown-body-line.HyperMD-list-line")];
    const bullet1 = listLines[0]!.querySelector<HTMLElement>(".list-bullet")!;
    const bullet2 = listLines[1]!.querySelector<HTMLElement>(".list-bullet")!;
    const codeNumbered = root.querySelector<HTMLElement>(".dropdown-body-line.HyperMD-codeblock.code-extension-numbered")!;
    return {
      headerTop: header.getBoundingClientRect().top,
      lastBodyBottom: lastBody.getBoundingClientRect().bottom,
      hoverTop: hoverBox.getBoundingClientRect().top,
      hoverBottom: hoverBox.getBoundingClientRect().bottom,
      guideRight: guide.getBoundingClientRect().right,
      bullet1Left: bullet1.getBoundingClientRect().left,
      bullet2Left: bullet2.getBoundingClientRect().left,
      listInlinePad: parseFloat(listLines[0]!.style.paddingInlineStart || "0"),
      listMarginLeft: parseFloat(getComputedStyle(listLines[0]!).marginLeft),
      codeLineLeft: codeNumbered.getBoundingClientRect().left,
      codeBeforeContent: getComputedStyle(codeNumbered, "::before").content,
    };
  });
  assert(layout.hoverTop <= layout.headerTop + 2 && layout.hoverBottom >= layout.lastBodyBottom - 2, `hover box covers full open dropdown: ${JSON.stringify(layout)}`);
  assert(layout.listInlinePad > 0 && layout.listMarginLeft > 0, `list line keeps inline padding and dropdown margin: ${JSON.stringify(layout)}`);
  assert(layout.bullet1Left - layout.guideRight >= 6, `bullet sits cleanly right of guide: ${JSON.stringify(layout)}`);
  assert(layout.bullet2Left > layout.bullet1Left + 10, `nested bullet indents further right than level-1 bullet: ${JSON.stringify(layout)}`);
  assert(layout.codeLineLeft > layout.guideRight, `code block clears dropdown guide: ${JSON.stringify(layout)}`);
  assert(layout.codeBeforeContent && layout.codeBeforeContent !== "none", `code-extension line numbers survive: ${layout.codeBeforeContent}`);
  if (screenshotFolder) await page.screenshot({ path: path.join(screenshotFolder, "light-expanded-hover.png") });

  // 6. Dark theme preserves visible hover/guide styling and clean layout.
  await page.evaluate(() => {
    document.body.className = "theme-dark mod-macos";
  });
  await waitFrames();
  const darkHoverBg = await page.evaluate(() => {
    const box = document.querySelector<HTMLElement>("#main .dropdown-hover-box");
    return box ? getComputedStyle(box).backgroundColor : "";
  });
  assert(parseAlpha(darkHoverBg) > 0.02, `dark theme hover box is visible: ${darkHoverBg}`);
  if (screenshotFolder) await page.screenshot({ path: path.join(screenshotFolder, "dark-expanded-hover.png") });
  await page.evaluate(() => {
    document.body.className = "theme-light mod-macos";
  });
  await waitFrames();

  // 7. Hover edit button enters title edit mode without leaking raw %%dropdown%% marker.
  await page.mouse.move(collapsedHeader.titleX, collapsedHeader.titleY);
  await waitFrames();
  await page.locator("#main .dropdown-edit-btn").first().click();
  await waitFrames();
  const editState = await page.evaluate(() => {
    const view = window.editors.get("main")!;
    const line = view.state.doc.lineAt(view.state.selection.main.head);
    const headerText = document.querySelector("#main .dropdown-title-line")?.textContent ?? "";
    return { lineNumber: line.number, hasRawMarker: headerText.includes("%%dropdown%%") };
  });
  assert.equal(editState.lineNumber, 2, "edit button puts cursor on title line");
  assert.equal(editState.hasRawMarker, false, "title edit keeps %%dropdown%% marker hidden");

  // 8. Collapse and verify Shift+End on collapsed title extends only to titleEnd, not into hidden body.
  await page.locator("#main .dropdown-chevron").first().click();
  await waitFrames();
  const startPos = await page.evaluate(() => {
    const view = window.editors.get("main")!;
    const titleLine = view.state.doc.line(2);
    const pos = titleLine.from + 2;
    view.dispatch({ selection: { anchor: pos } });
    view.focus();
    return pos;
  });
  await page.keyboard.press("Shift+End");
  await waitFrames();
  const selectionAfterShiftEnd = await page.evaluate(() => {
    const view = window.editors.get("main")!;
    const main = view.state.selection.main;
    const titleLine = view.state.doc.line(2);
    return { from: main.from, to: main.to, titleEnd: titleLine.from + titleLine.text.indexOf("%%dropdown%%") };
  });
  assert.equal(selectionAfterShiftEnd.from, startPos, `Shift+End keeps anchor at startPos: ${JSON.stringify(selectionAfterShiftEnd)}`);
  assert.equal(
    selectionAfterShiftEnd.to,
    selectionAfterShiftEnd.titleEnd,
    `Shift+End extends strictly to titleEnd without entering hidden body: ${JSON.stringify(selectionAfterShiftEnd)}`,
  );

  // 9. Cmd+F scrollIntoView inside collapsed body auto-expands the dropdown.
  await page.evaluate(() => {
    const view = window.editors.get("main")!;
    const pos = view.state.doc.toString().indexOf("Shipped on schedule");
    window.dispatchScrollIntoView("main", pos);
  });
  await waitFrames();
  const bodyAfterSearch = await page.evaluate(() => document.querySelectorAll("#main .dropdown-body-line").length);
  assert(bodyAfterSearch >= 10, "scrollIntoView inside collapsed body auto-expands dropdown");

  // 10. Right-click menu "Turn line into dropdown" and command "unwrap-dropdown" round-trip cleanly.
  const menuRoundTrip = await page.evaluate(() => {
    const view = window.editors.get("main")!;
    const before = view.state.doc.toString();
    const targetLine = view.state.doc.line(view.state.doc.lines);
    view.dispatch({ selection: { anchor: targetLine.from + 4 } });
    const titles = window.getContextMenuTitles("main");
    const turned = window.clickContextMenuItem("main", "Turn line into dropdown");
    const afterTurn = view.state.doc.toString();
    const unwrapped = window.runCommand("main", "unwrap-dropdown");
    const afterUnwrap = view.state.doc.toString();
    return { titles, turned, hasWrappedLine: afterTurn.includes("Plain standalone question to convert via menu.%%dropdown%%"), unwrapped, matchesBefore: afterUnwrap === before || afterUnwrap === `${before}\n` };
  });
  assert(menuRoundTrip.titles.includes("Turn line into dropdown"), `menu exposes Turn line into dropdown: ${JSON.stringify(menuRoundTrip.titles)}`);
  assert.equal(menuRoundTrip.turned, true);
  assert.equal(menuRoundTrip.hasWrappedLine, true);
  assert.equal(menuRoundTrip.unwrapped, true);
  assert.equal(menuRoundTrip.matchesBefore, true, "unwrap-dropdown restores original content");

  // 11. Source Mode reveals raw boundaries, and returning to Live Preview hides them again.
  await page.evaluate(() => window.setLivePreview("main", false));
  await waitFrames();
  const inSourceMode = await page.evaluate(() => document.querySelector("#main .cm-content")?.textContent?.includes("%%dropdown%%") ?? false);
  assert.equal(inSourceMode, true, "Source Mode shows raw %%dropdown%% markers");
  await page.evaluate(() => window.setLivePreview("main", true));
  await waitFrames();
  const backToLivePreview = await page.evaluate(() => document.querySelector("#main .cm-content")?.textContent?.includes("%%dropdown%%") ?? false);
  assert.equal(backToLivePreview, false, "returning to Live Preview hides markers again");

  assert.deepEqual(errors, [], `zero console/page errors: ${JSON.stringify(errors)}`);
  console.log("The dropdown-blocks editor test passed.");
} finally {
  await browser.close();
}
