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
  "*Consecutive first*%%dropdown%%",
  "First consecutive body.",
  "%%/dropdown%%",
  "*Consecutive second*%%dropdown%%",
  "Second consecutive body.",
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

  // 1. Collapsed by default with no leaked raw markers and compact persistent outlines around every visible dropdown.
  const initial = await page.evaluate(() => {
    const content = document.querySelector("#main .cm-content")!;
    const text = content.textContent ?? "";
    const boxes = [...document.querySelectorAll<HTMLElement>("#main .dropdown-box.is-collapsed")];
    const firstStyle = boxes[0] ? getComputedStyle(boxes[0]) : null;
    const rects = boxes.map((el) => {
      const rect = el.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom, height: rect.height };
    });
    return {
      hasMarker: text.includes("%%dropdown%%") || text.includes("%%/dropdown%%"),
      hasBody: text.includes("Two services diverged"),
      headerCount: content.querySelectorAll(".dropdown-title-line").length,
      bodyCount: content.querySelectorAll(".dropdown-body-line").length,
      boxCount: boxes.length,
      hoveredBoxCount: document.querySelectorAll("#main .dropdown-box.is-hovered").length,
      borderWidth: firstStyle?.borderTopWidth ?? "",
      borderColor: firstStyle?.borderTopColor ?? "",
      bg: firstStyle?.backgroundColor ?? "",
      rects,
    };
  });
  assert.equal(initial.hasMarker, false, "starts collapsed with hidden markers");
  assert.equal(initial.hasBody, false, "starts collapsed with hidden body");
  assert.equal(initial.headerCount, 4, "four top-level dropdown headers render");
  assert.equal(initial.bodyCount, 0, "starts with zero expanded body lines");
  assert.equal(initial.boxCount, 4, "every collapsed top-level dropdown shows a persistent outline");
  assert.equal(initial.hoveredBoxCount, 0, "no dropdown is hovered initially");
  assert.equal(initial.borderWidth, "1px", "collapsed resting box has 1px outline");
  assert(parseAlpha(initial.borderColor) > 0.05, `collapsed resting box outline is visible in light theme: ${initial.borderColor}`);
  assert.equal(parseAlpha(initial.bg), 0, `collapsed resting box keeps transparent background: ${initial.bg}`);
  assert(initial.rects[0]!.height >= 24, `collapsed box wraps title text cleanly: ${JSON.stringify(initial.rects[0])}`);
  assert(
    initial.rects[2]!.bottom < initial.rects[3]!.top,
    `consecutive collapsed boxes stay separated vertically: ${JSON.stringify(initial.rects.slice(2, 4))}`,
  );
  const collapsedBoxTop = initial.rects[0]!.top;
  const restingCollapsedBorderColor = initial.borderColor;
  if (screenshotFolder) await page.screenshot({ path: path.join(screenshotFolder, "light-collapsed-unhovered.png") });

  await page.evaluate(() => {
    document.body.className = "theme-dark mod-macos";
  });
  await waitFrames();
  const darkInitial = await page.evaluate(() => {
    const box = document.querySelector<HTMLElement>("#main .dropdown-box.is-collapsed")!;
    const style = getComputedStyle(box);
    return { borderColor: style.borderTopColor, bg: style.backgroundColor };
  });
  assert(parseAlpha(darkInitial.borderColor) > 0.05, `collapsed resting box outline is visible in dark theme: ${darkInitial.borderColor}`);
  assert.equal(parseAlpha(darkInitial.bg), 0, `dark collapsed resting box keeps transparent background: ${darkInitial.bg}`);
  if (screenshotFolder) await page.screenshot({ path: path.join(screenshotFolder, "dark-collapsed-unhovered.png") });
  await page.evaluate(() => {
    document.body.className = "theme-light mod-macos";
  });
  await waitFrames();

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
    const box = document.querySelector<HTMLElement>("#main .dropdown-box.is-collapsed.is-hovered");
    if (!box) return null;
    const rect = box.getBoundingClientRect();
    const style = getComputedStyle(box);
    return {
      top: rect.top,
      bottom: rect.bottom,
      width: rect.width,
      bg: style.backgroundColor,
      borderWidth: style.borderTopWidth,
      borderColor: style.borderTopColor,
    };
  });
  assert(hoverCollapsed, "hovering collapsed title shows hover overview box");
  assert.equal(hoverCollapsed.borderWidth, "1px", "collapsed hover box has 1px border");
  assert(parseAlpha(hoverCollapsed.borderColor) > 0.05, `collapsed hover box has visible border: ${hoverCollapsed.borderColor}`);
  assert.notEqual(
    hoverCollapsed.borderColor,
    restingCollapsedBorderColor,
    `hovering collapsed dropdown darkens box border: ${hoverCollapsed.borderColor} vs ${restingCollapsedBorderColor}`,
  );
  assert(parseAlpha(hoverCollapsed.bg) > 0.02, `hover box has visible fill: ${hoverCollapsed.bg}`);
  if (screenshotFolder) await page.screenshot({ path: path.join(screenshotFolder, "light-collapsed-hover.png") });

  await page.mouse.move(collapsedHeader.chevronX, collapsedHeader.chevronY);
  await waitFrames();
  const hoverChevronCount = await page.evaluate(() => document.querySelectorAll("#main .dropdown-box.is-collapsed.is-hovered").length);
  assert.equal(hoverChevronCount, 1, "hovering chevron widget keeps hover overview box alive");

  // 4. Click directly on italicized title text expands and shrinks (including rapid back-to-back clicks) without entering edit mode or exposing raw markdown.
  const italicTitlePos = await page.evaluate(() => {
    const em = document.querySelector<HTMLElement>("#main .dropdown-title-line .cm-em");
    if (!em) return null;
    const rect = em.getBoundingClientRect();
    return { x: rect.left + rect.width * 0.5, y: rect.top + rect.height * 0.5 };
  });
  assert(italicTitlePos, "first dropdown title renders italicized .cm-em text");
  await page.mouse.click(italicTitlePos.x, italicTitlePos.y);
  await waitFrames();
  const expandedState = await page.evaluate(() => {
    const root = document.querySelector("#main")!;
    const header = root.querySelector<HTMLElement>(".dropdown-title-line")!;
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
      isClickToToggle: header.classList.contains("is-click-to-toggle"),
      isEditingTitle: header.classList.contains("is-editing-title"),
      hasRawItalicStars: (header.textContent ?? "").includes("*"),
    };
  });
  assert(expandedState.bodyCount >= 10, `dropdown expanded with body lines: ${expandedState.bodyCount}`);
  assert(expandedState.strongTexts.includes("Context:"), `bold rendered immediately on expand: ${JSON.stringify(expandedState.strongTexts)}`);
  assert.equal(expandedState.hasRawBold, false, "no raw ** markers visible after expand");
  assert.equal(expandedState.rawUnformattedBullets, 0, "no unformatted '- ' bullet lines after expand");
  assert(expandedState.listBullets >= 2, `bullets rendered immediately on expand: ${expandedState.listBullets}`);
  assert.equal(expandedState.isClickToToggle, true, "clicking title text stays in click-to-toggle mode");
  assert.equal(expandedState.isEditingTitle, false, "clicking title text does not enter title-edit mode");
  assert.equal(expandedState.hasRawItalicStars, false, "clicking italicized title keeps * markers hidden");

  // Rapid second click on italicized title text collapses back cleanly instead of selecting text or entering edit mode.
  await page.mouse.click(italicTitlePos.x, italicTitlePos.y);
  await waitFrames();
  const collapsedByTitleClick = await page.evaluate(() => {
    const root = document.querySelector("#main")!;
    const header = root.querySelector<HTMLElement>(".dropdown-title-line")!;
    return {
      bodyCount: root.querySelectorAll(".dropdown-body-line").length,
      isCollapsed: header.classList.contains("dropdown-is-collapsed"),
      isEditingTitle: header.classList.contains("is-editing-title"),
    };
  });
  assert.deepEqual(
    collapsedByTitleClick,
    { bodyCount: 0, isCollapsed: true, isEditingTitle: false },
    "clicking italicized title text collapses the open dropdown cleanly",
  );
  await page.mouse.click(italicTitlePos.x, italicTitlePos.y);
  await waitFrames();
  const reExpandedBodyCount = await page.evaluate(() => document.querySelectorAll("#main .dropdown-body-line").length);
  assert(reExpandedBodyCount >= 10, "clicking italicized title text expands the dropdown again");

  // 5. Unhovered expanded dropdown keeps a persistent neutral box outline with transparent fill, and its collapsed nested dropdown shows a compact inset box.
  await page.mouse.move(0, 0);
  await waitFrames();
  const expandedUnhovered = await page.evaluate(() => {
    const root = document.querySelector("#main")!;
    const header = root.querySelector<HTMLElement>(".dropdown-title-line")!;
    const bodyLines = [...root.querySelectorAll<HTMLElement>(".dropdown-body-line")];
    const lastBody = bodyLines[bodyLines.length - 1]!;
    const expandedBoxes = [...root.querySelectorAll<HTMLElement>(".dropdown-box.is-expanded")];
    const collapsedBoxes = [...root.querySelectorAll<HTMLElement>(".dropdown-box.is-collapsed")];
    const box = expandedBoxes[0]!;
    const style = getComputedStyle(box);
    const outerRect = box.getBoundingClientRect();
    const nestedCollapsedRect = collapsedBoxes[0]!.getBoundingClientRect();
    return {
      expandedCount: expandedBoxes.length,
      collapsedCount: collapsedBoxes.length,
      hoveredBoxes: root.querySelectorAll(".dropdown-box.is-hovered").length,
      headerTop: header.getBoundingClientRect().top,
      lastBodyBottom: lastBody.getBoundingClientRect().bottom,
      outer: { left: outerRect.left, right: outerRect.right, top: outerRect.top, bottom: outerRect.bottom },
      nestedCollapsed: {
        left: nestedCollapsedRect.left,
        right: nestedCollapsedRect.right,
        top: nestedCollapsedRect.top,
        bottom: nestedCollapsedRect.bottom,
      },
      bg: style.backgroundColor,
      borderWidth: style.borderTopWidth,
      borderColor: style.borderTopColor,
    };
  });
  assert.equal(expandedUnhovered.expandedCount, 1, "unhovered expanded dropdown renders one expanded box");
  assert.equal(expandedUnhovered.collapsedCount, 4, "nested collapsed dropdown and three remaining collapsed dropdowns each render compact boxes");
  assert.equal(expandedUnhovered.hoveredBoxes, 0, "unhovered expanded dropdown is not marked hovered");
  assert.equal(expandedUnhovered.borderWidth, "1px", "expanded box has 1px outline");
  assert(parseAlpha(expandedUnhovered.borderColor) > 0.05, `expanded box outline is visible in light theme: ${expandedUnhovered.borderColor}`);
  assert.equal(parseAlpha(expandedUnhovered.bg), 0, `unhovered expanded box keeps transparent background: ${expandedUnhovered.bg}`);
  assert(
    expandedUnhovered.outer.top <= expandedUnhovered.headerTop + 3 && expandedUnhovered.outer.bottom >= expandedUnhovered.lastBodyBottom + 3,
    `expanded box frames full open dropdown: ${JSON.stringify(expandedUnhovered)}`,
  );
  assert(
    Math.abs(expandedUnhovered.outer.top - collapsedBoxTop) <= 1,
    `expanding keeps top border stable without vertical jump: ${expandedUnhovered.outer.top} vs ${collapsedBoxTop}`,
  );
  assert(
    expandedUnhovered.nestedCollapsed.left > expandedUnhovered.outer.left + 8 &&
      expandedUnhovered.nestedCollapsed.right < expandedUnhovered.outer.right - 2 &&
      expandedUnhovered.nestedCollapsed.top > expandedUnhovered.outer.top &&
      expandedUnhovered.nestedCollapsed.bottom < expandedUnhovered.outer.bottom,
    `collapsed nested box sits strictly inside outer expanded box: ${JSON.stringify(expandedUnhovered)}`,
  );
  if (screenshotFolder) await page.screenshot({ path: path.join(screenshotFolder, "light-expanded-unhovered.png") });

  await page.evaluate(() => {
    document.body.className = "theme-dark mod-macos";
  });
  await waitFrames();
  const darkExpandedUnhovered = await page.evaluate(() => {
    const box = document.querySelector<HTMLElement>("#main .dropdown-box.is-expanded")!;
    const style = getComputedStyle(box);
    return { bg: style.backgroundColor, borderColor: style.borderTopColor };
  });
  assert(parseAlpha(darkExpandedUnhovered.borderColor) > 0.05, `dark theme expanded box outline is visible: ${darkExpandedUnhovered.borderColor}`);
  assert.equal(parseAlpha(darkExpandedUnhovered.bg), 0, `dark theme unhovered expanded box keeps transparent background: ${darkExpandedUnhovered.bg}`);
  if (screenshotFolder) await page.screenshot({ path: path.join(screenshotFolder, "dark-expanded-unhovered.png") });
  await page.evaluate(() => {
    document.body.className = "theme-light mod-macos";
  });
  await waitFrames();

  // 6. Hovering expanded dropdown darkens the outline and adds subtle fill without duplicating the box, keeping inline List-Indent + guide + code-extension intact.
  await page.mouse.move(collapsedHeader.titleX, collapsedHeader.titleY);
  await waitFrames();
  const layout = await page.evaluate(() => {
    const root = document.querySelector("#main")!;
    const header = root.querySelector<HTMLElement>(".dropdown-title-line")!;
    const bodyLines = [...root.querySelectorAll<HTMLElement>(".dropdown-body-line")];
    const lastBody = bodyLines[bodyLines.length - 1]!;
    const hoverBox = root.querySelector<HTMLElement>(".dropdown-box.is-expanded.is-hovered")!;
    const guide = root.querySelector<HTMLElement>(".dropdown-guide-line")!;
    const listLines = [...root.querySelectorAll<HTMLElement>(".dropdown-body-line.HyperMD-list-line")];
    const bullet1 = listLines[0]!.querySelector<HTMLElement>(".list-bullet")!;
    const bullet2 = listLines[1]!.querySelector<HTMLElement>(".list-bullet")!;
    const codeNumbered = root.querySelector<HTMLElement>(".dropdown-body-line.HyperMD-codeblock.code-extension-numbered")!;
    const hoverStyle = getComputedStyle(hoverBox);
    return {
      expandedBoxes: root.querySelectorAll(".dropdown-box.is-expanded").length,
      hoveredBoxes: root.querySelectorAll(".dropdown-box.is-hovered").length,
      hoverBg: hoverStyle.backgroundColor,
      hoverBorder: hoverStyle.borderTopColor,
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
  assert.equal(layout.expandedBoxes, 1, "hovering expanded dropdown does not stack a second expanded box");
  assert.equal(layout.hoveredBoxes, 1, "only the hovered expanded dropdown carries is-hovered");
  assert(parseAlpha(layout.hoverBg) > 0.02, `hovered expanded box has visible fill: ${layout.hoverBg}`);
  assert(parseAlpha(layout.hoverBorder) > 0.05, `hovered expanded box has visible border: ${layout.hoverBorder}`);
  assert.notEqual(
    layout.hoverBorder,
    expandedUnhovered.borderColor,
    `hovering expanded dropdown darkens box border: ${layout.hoverBorder} vs ${expandedUnhovered.borderColor}`,
  );
  assert(layout.hoverTop <= layout.headerTop + 3 && layout.hoverBottom >= layout.lastBodyBottom + 3, `hover box covers full open dropdown: ${JSON.stringify(layout)}`);
  assert(layout.listInlinePad > 0 && layout.listMarginLeft > 0, `list line keeps inline padding and dropdown margin: ${JSON.stringify(layout)}`);
  assert(layout.bullet1Left - layout.guideRight >= 6, `bullet sits cleanly right of guide: ${JSON.stringify(layout)}`);
  assert(layout.bullet2Left > layout.bullet1Left + 10, `nested bullet indents further right than level-1 bullet: ${JSON.stringify(layout)}`);
  assert(layout.codeLineLeft > layout.guideRight, `code block clears dropdown guide: ${JSON.stringify(layout)}`);
  assert(layout.codeBeforeContent && layout.codeBeforeContent !== "none", `code-extension line numbers survive: ${layout.codeBeforeContent}`);
  if (screenshotFolder) await page.screenshot({ path: path.join(screenshotFolder, "light-expanded-hover.png") });

  // 7. Dark theme preserves visible hover/guide styling and darker hover border contrast.
  await page.evaluate(() => {
    document.body.className = "theme-dark mod-macos";
  });
  await waitFrames();
  const darkHover = await page.evaluate(() => {
    const box = document.querySelector<HTMLElement>("#main .dropdown-box.is-expanded.is-hovered");
    if (!box) return { bg: "", border: "" };
    const style = getComputedStyle(box);
    return { bg: style.backgroundColor, border: style.borderTopColor };
  });
  assert(parseAlpha(darkHover.bg) > 0.02, `dark theme hover box is visible: ${darkHover.bg}`);
  assert(parseAlpha(darkHover.border) > 0.05, `dark theme hover box border is visible: ${darkHover.border}`);
  assert.notEqual(
    darkHover.border,
    darkExpandedUnhovered.borderColor,
    `dark theme hover darkens/strengthens border: ${darkHover.border} vs ${darkExpandedUnhovered.borderColor}`,
  );
  if (screenshotFolder) await page.screenshot({ path: path.join(screenshotFolder, "dark-expanded-hover.png") });
  await page.evaluate(() => {
    document.body.className = "theme-light mod-macos";
  });
  await waitFrames();

  // 8. Nested expanded dropdown nests strictly inside the outer box on all sides without overlapping the line below.
  const nestedHeaderPos = await page.evaluate(() => {
    const header = [...document.querySelectorAll<HTMLElement>("#main .dropdown-title-line")].find((el) =>
      (el.textContent ?? "").includes("Nested follow-up detail"),
    )!;
    const rect = header.getBoundingClientRect();
    return { x: rect.left + rect.width * 0.4, y: rect.top + rect.height * 0.5 };
  });
  await page.mouse.click(nestedHeaderPos.x, nestedHeaderPos.y);
  await waitFrames();
  await page.mouse.move(0, 0);
  await waitFrames();
  const nestedLayout = await page.evaluate(() => {
    const root = document.querySelector("#main")!;
    const boxes = [...root.querySelectorAll<HTMLElement>(".dropdown-box.is-expanded")].map((el) => {
      const rect = el.getBoundingClientRect();
      return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
    });
    const resultLine = [...root.querySelectorAll<HTMLElement>(".dropdown-body-line")].find((el) =>
      (el.textContent ?? "").includes("Shipped on schedule"),
    )!;
    return {
      boxes,
      hoveredCount: root.querySelectorAll(".dropdown-box.is-hovered").length,
      resultTop: resultLine.getBoundingClientRect().top,
    };
  });
  assert.equal(nestedLayout.boxes.length, 2, "outer and inner expanded dropdowns both draw boxes");
  assert.equal(nestedLayout.hoveredCount, 0, "neither nested box is hovered when pointer is outside");
  const [outerBox, innerBox] = nestedLayout.boxes;
  assert(outerBox && innerBox);
  assert(innerBox.left > outerBox.left + 8, `inner box insets left of outer: ${JSON.stringify(nestedLayout)}`);
  assert(innerBox.right < outerBox.right - 2, `inner box insets right of outer: ${JSON.stringify(nestedLayout)}`);
  assert(innerBox.top > outerBox.top, `inner box sits below outer top: ${JSON.stringify(nestedLayout)}`);
  assert(innerBox.bottom < outerBox.bottom, `inner box sits above outer bottom: ${JSON.stringify(nestedLayout)}`);
  assert(nestedLayout.resultTop >= innerBox.bottom - 1, `Result line clears inner box bottom: ${JSON.stringify(nestedLayout)}`);
  if (screenshotFolder) await page.screenshot({ path: path.join(screenshotFolder, "light-nested-expanded.png") });

  await page.evaluate(() => {
    document.body.className = "theme-dark mod-macos";
  });
  await waitFrames();
  if (screenshotFolder) await page.screenshot({ path: path.join(screenshotFolder, "dark-nested-expanded.png") });
  await page.evaluate(() => {
    document.body.className = "theme-light mod-macos";
  });
  await waitFrames();

  await page.mouse.move(nestedHeaderPos.x, nestedHeaderPos.y);
  await waitFrames();
  const nestedHoverState = await page.evaluate(() => ({
    hoveredCount: document.querySelectorAll("#main .dropdown-box.is-expanded.is-hovered").length,
    unhoveredCount: document.querySelectorAll("#main .dropdown-box.is-expanded:not(.is-hovered)").length,
  }));
  assert.deepEqual(nestedHoverState, { hoveredCount: 1, unhoveredCount: 1 }, "hovering inner expanded box highlights only inner box");
  await page.mouse.click(nestedHeaderPos.x, nestedHeaderPos.y);
  await waitFrames();

  // 9. Consecutive expanded dropdowns with no blank line between them do not overlap vertically.
  for (const label of ["Consecutive first", "Consecutive second"]) {
    const pos = await page.evaluate((needle: string) => {
      const header = [...document.querySelectorAll<HTMLElement>("#main .dropdown-title-line")].find((el) =>
        (el.textContent ?? "").includes(needle),
      )!;
      header.scrollIntoView({ block: "center" });
      const rect = header.getBoundingClientRect();
      return { x: rect.left + rect.width * 0.4, y: rect.top + rect.height * 0.5 };
    }, label);
    await waitFrames();
    await page.mouse.click(pos.x, pos.y);
    await waitFrames();
  }
  await page.mouse.move(0, 0);
  await waitFrames();
  const consecutiveBoxes = await page.evaluate(() => {
    const boxes = [...document.querySelectorAll<HTMLElement>("#main .dropdown-box.is-expanded")].map((el) => {
      const rect = el.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom };
    });
    return boxes.slice(-2);
  });
  assert.equal(consecutiveBoxes.length, 2, "both consecutive expanded dropdowns draw boxes");
  assert(
    consecutiveBoxes[0]!.bottom < consecutiveBoxes[1]!.top,
    `consecutive expanded boxes stay separated vertically: ${JSON.stringify(consecutiveBoxes)}`,
  );
  if (screenshotFolder) await page.screenshot({ path: path.join(screenshotFolder, "light-consecutive-expanded.png") });
  for (const label of ["Consecutive first", "Consecutive second"]) {
    const pos = await page.evaluate((needle: string) => {
      const header = [...document.querySelectorAll<HTMLElement>("#main .dropdown-title-line")].find((el) =>
        (el.textContent ?? "").includes(needle),
      )!;
      const rect = header.getBoundingClientRect();
      return { x: rect.left + rect.width * 0.4, y: rect.top + rect.height * 0.5 };
    }, label);
    await page.mouse.click(pos.x, pos.y);
    await waitFrames();
  }
  await page.evaluate(() => {
    document.querySelector<HTMLElement>("#main .cm-scroller")!.scrollTop = 0;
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

  // 8. Collapse via chevron exits title-edit mode so title text clicks toggle again, then verify Shift+End stops at titleEnd.
  await page.locator("#main .dropdown-chevron").first().click();
  await waitFrames();
  const afterChevronCollapse = await page.evaluate(() => {
    const header = document.querySelector<HTMLElement>("#main .dropdown-title-line")!;
    return {
      isCollapsed: header.classList.contains("dropdown-is-collapsed"),
      isClickToToggle: header.classList.contains("is-click-to-toggle"),
      isEditingTitle: header.classList.contains("is-editing-title"),
    };
  });
  assert.deepEqual(
    afterChevronCollapse,
    { isCollapsed: true, isClickToToggle: true, isEditingTitle: false },
    "chevron collapse clears title-edit mode",
  );
  await page.mouse.click(italicTitlePos.x, italicTitlePos.y);
  await waitFrames();
  const expandedAfterEditExit = await page.evaluate(() => document.querySelectorAll("#main .dropdown-body-line").length);
  assert(expandedAfterEditExit >= 10, "clicking italicized title expands again after chevron exited edit mode");
  await page.mouse.click(italicTitlePos.x, italicTitlePos.y);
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

  // 11. Source Mode reveals raw boundaries and hides box outlines, and returning to Live Preview restores them.
  await page.evaluate(() => window.setLivePreview("main", false));
  await waitFrames();
  const inSourceMode = await page.evaluate(() => ({
    hasMarkers: document.querySelector("#main .cm-content")?.textContent?.includes("%%dropdown%%") ?? false,
    boxCount: document.querySelectorAll("#main .dropdown-box").length,
  }));
  assert.deepEqual(inSourceMode, { hasMarkers: true, boxCount: 0 }, "Source Mode shows raw %%dropdown%% markers and no boxes");
  await page.evaluate(() => window.setLivePreview("main", true));
  await waitFrames();
  const backToLivePreview = await page.evaluate(() => ({
    hasMarkers: document.querySelector("#main .cm-content")?.textContent?.includes("%%dropdown%%") ?? false,
    expandedBoxes: document.querySelectorAll("#main .dropdown-box.is-expanded").length,
  }));
  assert.equal(backToLivePreview.hasMarkers, false, "returning to Live Preview hides markers again");
  assert(backToLivePreview.expandedBoxes >= 1, `returning to Live Preview restores expanded box outline: ${JSON.stringify(backToLivePreview)}`);

  assert.deepEqual(errors, [], `zero console/page errors: ${JSON.stringify(errors)}`);
  console.log("The dropdown-blocks editor test passed.");
} finally {
  await browser.close();
}
