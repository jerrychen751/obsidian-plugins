import { syntaxTree } from "@codemirror/language";
import { RangeSetBuilder, StateEffect, type EditorState, type Line } from "@codemirror/state";
import { Decoration, ViewPlugin, type DecorationSet, type EditorView, type ViewUpdate } from "@codemirror/view";
import { loadPrism } from "obsidian";
import { createHighlighterCore, type HighlighterCore, type LanguageRegistration, type ThemedToken, type ThemeRegistration } from "shiki/core";
import { createOnigurumaEngine } from "shiki/engine/oniguruma";
import bash from "@shikijs/langs/shellscript";
import c from "@shikijs/langs/c";
import cpp from "@shikijs/langs/cpp";
import csharp from "@shikijs/langs/csharp";
import css from "@shikijs/langs/css";
import diff from "@shikijs/langs/diff";
import docker from "@shikijs/langs/docker";
import go from "@shikijs/langs/go";
import html from "@shikijs/langs/html";
import ini from "@shikijs/langs/ini";
import java from "@shikijs/langs/java";
import javascript from "@shikijs/langs/javascript";
import json from "@shikijs/langs/json";
import jsonc from "@shikijs/langs/jsonc";
import jsx from "@shikijs/langs/jsx";
import kotlin from "@shikijs/langs/kotlin";
import latex from "@shikijs/langs/latex";
import lua from "@shikijs/langs/lua";
import make from "@shikijs/langs/make";
import markdown from "@shikijs/langs/markdown";
import powershell from "@shikijs/langs/powershell";
import python from "@shikijs/langs/python";
import rust from "@shikijs/langs/rust";
import scss from "@shikijs/langs/scss";
import sql from "@shikijs/langs/sql";
import swift from "@shikijs/langs/swift";
import toml from "@shikijs/langs/toml";
import tsx from "@shikijs/langs/tsx";
import typescript from "@shikijs/langs/typescript";
import xml from "@shikijs/langs/xml";
import yaml from "@shikijs/langs/yaml";
// The theme files VS Code loads: Binaryify/OneDark-Pro (MIT) for dark mode and Winter is Coming Light (MIT) for light mode.
import oneDarkPro from "./OneDark-Pro.json";
import winterIsComingLight from "./winter-is-coming-light.json";

const LANGUAGE_BUNDLES: LanguageRegistration[][] = [
  bash, c, cpp, csharp, css, diff, docker, go, html, ini, java, javascript, json, jsonc, jsx, kotlin, latex, lua, make,
  markdown, powershell, python, rust, scss, sql, swift, toml, tsx, typescript, xml, yaml,
];

const LANGUAGES: LanguageRegistration[] = LANGUAGE_BUNDLES.flat();
const GRAMMAR_REGISTRATION = new Map<string, LanguageRegistration[]>(
  LANGUAGE_BUNDLES.flatMap((bundle) => bundle.map((lang): [string, LanguageRegistration[]] => [lang.name, bundle])),
);

// Fence name -> grammar name. Starts with the names and aliases the grammars declare, then adds
// fence names people write that no grammar declares.
export const GRAMMAR_BY_FENCE = new Map<string, string>([
  ...LANGUAGES.flatMap((lang) => [lang.name, ...(lang.aliases ?? [])].map((name): [string, string] => [name, lang.name])),
  ["py3", "python"], ["python3", "python"], ["golang", "go"], ["h", "c"],
  ["cc", "cpp"], ["cxx", "cpp"], ["hh", "cpp"], ["hpp", "cpp"],
  ["console", "shellscript"], ["postgres", "sql"], ["psql", "sql"], ["svg", "xml"],
]);

// A console block is a transcript with prompts and output in it, so it is highlighted as shell but never run.
export function findRunGrammar(language: string): string | undefined {
  return language === "console" ? undefined : GRAMMAR_BY_FENCE.get(language);
}

const LIGHT_FOREGROUND = (winterIsComingLight.tokenColors[0]?.settings.foreground ?? "#002339").toLowerCase();
const DARK_FOREGROUND = oneDarkPro.colors["editor.foreground"].toLowerCase();
const MAX_HIGHLIGHT_CHARS = 100_000;

let loading: Promise<HighlighterCore> | undefined;
// Set once loading finishes, so the editor, which must answer synchronously, can skip the promise.
let highlighter: HighlighterCore | undefined;
const loadedGrammars = new Set<string>();
const loadingGrammars = new Map<string, Promise<void>>();
const tokenCache = new Map<string, ThemedToken[][]>();
const markByStyle = new Map<string, Decoration>();
let highlighterGeneration = 0;

// The first call builds the highlighter; later calls return the same promise.
function loadHighlighter(): Promise<HighlighterCore> {
  if (!loading) {
    const gen = highlighterGeneration;
    loading = createHighlighterCore({
      // A JSON import types "type" as a plain string, which the theme type rejects, hence the double cast.
      themes: [winterIsComingLight as unknown as ThemeRegistration, oneDarkPro as unknown as ThemeRegistration],
      langs: [],
      // Oniguruma is the regex engine VS Code runs these grammars on, so tokens split the same way.
      engine: createOnigurumaEngine(import("shiki/wasm")),
    }).then((core) => {
      if (gen !== highlighterGeneration) {
        core.dispose();
        throw new Error("Highlighter disposed during initialization.");
      }
      highlighter = core;
      return core;
    }).catch((error) => {
      if (gen === highlighterGeneration) loading = undefined;
      throw error;
    });
  }
  return loading;
}

function collectEmbeddedGrammars(bundle: LanguageRegistration[], seen = new Set<string>()): LanguageRegistration[] {
  const result: LanguageRegistration[] = [];
  const visit = (regs: LanguageRegistration[]) => {
    for (const reg of regs) {
      if (seen.has(reg.name)) continue;
      seen.add(reg.name);
      for (const embedded of reg.embeddedLangs ?? []) {
        const embeddedBundle = GRAMMAR_REGISTRATION.get(embedded);
        if (embeddedBundle) visit(embeddedBundle);
      }
      result.push(reg);
    }
  };
  visit(bundle);
  return result;
}

async function ensureGrammarLoaded(core: HighlighterCore, grammar: string): Promise<boolean> {
  if (loadedGrammars.has(grammar)) return true;
  const bundle = GRAMMAR_REGISTRATION.get(grammar);
  if (!bundle) return false;
  let pending = loadingGrammars.get(grammar);
  if (!pending) {
    const gen = highlighterGeneration;
    const toLoad = collectEmbeddedGrammars(bundle).filter((reg) => !loadedGrammars.has(reg.name));
    pending = (toLoad.length > 0 ? core.loadLanguage(...toLoad) : Promise.resolve()).then(() => {
      if (gen !== highlighterGeneration) return;
      for (const reg of toLoad) loadedGrammars.add(reg.name);
      loadedGrammars.add(grammar);
    }).finally(() => {
      if (gen === highlighterGeneration) loadingGrammars.delete(grammar);
    });
    loadingGrammars.set(grammar, pending);
  }
  await pending;
  return loadedGrammars.has(grammar);
}

export function disposeHighlighter(): void {
  highlighterGeneration++;
  highlighter?.dispose();
  highlighter = undefined;
  loading = undefined;
  loadedGrammars.clear();
  loadingGrammars.clear();
  tokenCache.clear();
  markByStyle.clear();
}

function tokenize(core: HighlighterCore, grammar: string, code: string): ThemedToken[][] {
  const key = grammar + "\n" + code;
  let lines = tokenCache.get(key);
  if (!lines) {
    lines = core.codeToTokens(code, {
      lang: grammar,
      themes: { light: winterIsComingLight.name, dark: oneDarkPro.name },
      defaultColor: false,
    }).tokens;
    // A Map iterates in insertion order, so the first key is the oldest entry.
    if (tokenCache.size >= 200) tokenCache.delete(tokenCache.keys().next().value!);
    tokenCache.set(key, lines);
  }
  return lines;
}

function buildTokenStyle(token: ThemedToken): string {
  const htmlStyle = token.htmlStyle;
  const light = (htmlStyle?.["--shiki-light"] ?? LIGHT_FOREGROUND).toLowerCase();
  const dark = (htmlStyle?.["--shiki-dark"] ?? DARK_FOREGROUND).toLowerCase();
  // Custom properties avoid CSS light-dark(), which fails on iOS < 17.5 and older Electron installers.
  let css = `--ce-l:${light};--ce-d:${dark}`;
  // Winter is Coming Light marks keywords, functions and variables italic; light mode omits italics to match the personal site.
  if (htmlStyle?.["--shiki-dark-font-style"] === "italic") css += ";font-style:var(--ce-dark-italic)";
  const isLightBold = htmlStyle?.["--shiki-light-font-weight"] === "bold";
  const isDarkBold = htmlStyle?.["--shiki-dark-font-weight"] === "bold";
  if (isLightBold && isDarkBold) css += ";font-weight:bold";
  else if (isLightBold) css += ";font-weight:var(--ce-light-bold)";
  else if (isDarkBold) css += ";font-weight:var(--ce-dark-bold)";
  const lightDeco = htmlStyle?.["--shiki-light-text-decoration"];
  const darkDeco = htmlStyle?.["--shiki-dark-text-decoration"];
  const isLightUnderline = lightDeco === "underline";
  const isDarkUnderline = darkDeco === "underline";
  if (isLightUnderline && isDarkUnderline) css += ";text-decoration:underline";
  else if (isLightUnderline) css += ";text-decoration:var(--ce-light-underline)";
  else if (isDarkUnderline) css += ";text-decoration:var(--ce-dark-underline)";
  if (lightDeco === "line-through") css += ";text-decoration:var(--ce-light-strike)";
  return css;
}

// Fills an element with a block of code in the colors of its language.
export async function renderCode(el: HTMLElement, grammar: string, text: string): Promise<boolean> {
  if (text.length > MAX_HIGHLIGHT_CHARS) return false;
  try {
    const core = await loadHighlighter();
    if (!(await ensureGrammarLoaded(core, grammar))) return false;
    const fragment = document.createDocumentFragment();
    let lines = tokenize(core, grammar, text);
    // The text of a rendered block ends in a newline, which would otherwise show as an empty numbered line.
    // slice copies, because the array belongs to the token cache.
    if (lines.length > 1 && lines[lines.length - 1]?.every((token) => token.content === "")) lines = lines.slice(0, -1);
    lines.forEach((line, index) => {
      // One element per line, so the style sheet can number lines and a wrapped line keeps one number.
      const row = fragment.appendChild(document.createElement("span"));
      row.className = "code-extension-line";
      for (const token of line) {
        const span = document.createElement("span");
        span.className = "code-extension-token";
        span.style.cssText = buildTokenStyle(token);
        span.textContent = token.content;
        row.append(span);
      }
      if (index < lines.length - 1) row.append("\n");
    });
    el.replaceChildren(fragment);
    return true;
  } catch (error) {
    console.error("Code Extension: highlighting failed:", error);
    return false;
  }
}

// Reading view. Obsidian calls this for every rendered section of a note.
export function highlightRenderedCode(el: HTMLElement): void {
  for (const code of el.querySelectorAll<HTMLElement>("pre > code[class*='language-']")) {
    const fence = [...code.classList].find((name) => name.startsWith("language-"))?.slice("language-".length).toLowerCase();
    const grammar = fence && GRAMMAR_BY_FENCE.get(fence);
    if (!grammar) continue;
    const text = code.textContent ?? "";
    if (text.length > MAX_HIGHLIGHT_CHARS) continue;
    // Mark is-loaded synchronously so Obsidian's Prism post-processor does not race and overwrite Shiki's DOM.
    code.classList.add("is-loaded");
    void renderCode(code, grammar, text).then((rendered) => {
      if (rendered) return;
      code.classList.remove("is-loaded");
      if (typeof loadPrism !== "function") return;
      void loadPrism().then((prism: { highlightElement?: (target: HTMLElement) => void } | null | undefined) => {
        prism?.highlightElement?.(code);
        code.classList.add("is-loaded");
      }).catch(() => undefined);
    });
  }
}

// Editor (live preview and source mode).

const refreshEffect = StateEffect.define<null>();

type LineKind = "begin" | "end" | "code" | null;

// Obsidian names each syntax node after its CSS classes joined by "_", e.g. "HyperMD-codeblock_HyperMD-codeblock-begin".
function getLineKind(state: EditorState, line: Line): LineKind {
  let kind: LineKind = null;
  syntaxTree(state).iterate({
    from: line.from,
    to: line.to,
    enter: (node) => {
      const classes = node.type.name.split("_");
      if (classes.includes("HyperMD-codeblock-begin")) kind = "begin";
      else if (classes.includes("HyperMD-codeblock-end")) kind = "end";
      else if (kind === null && (classes.includes("HyperMD-codeblock") || classes.includes("hmd-codeblock"))) kind = "code";
    },
  });
  return kind;
}

interface OpenBlock {
  grammar: string | undefined;
  firstLine: number;
  // Length of the indentation, "> " quote markers or list marker in front of the fence; code lines are indented by as much.
  prefix: number;
}

function readOpeningFence(line: Line): OpenBlock {
  const match = /^([\s>]*(?:(?:[-*+]|\d+[.)])\s+)?)(?:`{3,}|~{3,})\s*([^\s`{,]*)/.exec(line.text);
  return { grammar: GRAMMAR_BY_FENCE.get(match?.[2]?.toLowerCase() ?? ""), firstLine: line.number + 1, prefix: match?.[1]?.length ?? 0 };
}

// When the viewport starts inside a code block, its opening fence is somewhere above.
function findOpenBlockAbove(state: EditorState, lineNumber: number): OpenBlock | null {
  for (let n = lineNumber - 1; n >= 1 && n > lineNumber - 5000; n--) {
    const line = state.doc.line(n);
    const kind = getLineKind(state, line);
    if (kind === "begin") return readOpeningFence(line);
    // Blank lines inside a block produce no syntax node, so only a non-blank line with no code node ends the search.
    if (kind === "end" || (kind === null && line.text.trim() !== "")) return null;
  }
  return null;
}

function addBlockMarks(
  builder: RangeSetBuilder<Decoration>,
  core: HighlighterCore,
  state: EditorState,
  block: OpenBlock,
  lastLine: number,
  visibleFrom: number,
  markedThrough: number,
  missingGrammars: Set<string>,
): void {
  if (!block.grammar || lastLine < block.firstLine) return;
  if (!loadedGrammars.has(block.grammar)) {
    missingGrammars.add(block.grammar);
    return;
  }
  const lines: Line[] = [];
  const offsets: number[] = [];
  let charCount = 0;
  for (let n = block.firstLine; n <= lastLine; n++) {
    const line = state.doc.line(n);
    const lead = /^[\s>]*/.exec(line.text)?.[0].length ?? 0;
    const off = Math.min(lead, block.prefix);
    charCount += line.text.length - off + 1;
    if (charCount > MAX_HIGHLIGHT_CHARS) return;
    lines.push(line);
    offsets.push(off);
  }
  const code = lines.map((line, i) => line.text.slice(offsets[i])).join("\n");
  tokenize(core, block.grammar, code).forEach((tokens, i) => {
    const line = lines[i];
    if (!line || line.to < visibleFrom || line.number <= markedThrough) return;
    let pos = line.from + (offsets[i] ?? 0);
    for (const token of tokens) {
      const end = pos + token.content.length;
      if (token.content.trim() !== "") {
        const style = buildTokenStyle(token);
        let mark = markByStyle.get(style);
        if (!mark) {
          mark = Decoration.mark({ class: "code-extension-token", attributes: { style } });
          markByStyle.set(style, mark);
        }
        builder.add(pos, end, mark);
      }
      pos = end;
    }
  });
}

function buildDecorations(view: EditorView, onNeedGrammars: (grammars: Set<string>) => void): DecorationSet {
  const core = highlighter;
  if (!core) return Decoration.none;
  const { state } = view;
  const builder = new RangeSetBuilder<Decoration>();
  const missingGrammars = new Set<string>();
  // CodeMirror splits a very long line into several visible ranges, and marking that line once per range would add marks out of order.
  let markedThrough = 0;
  for (const { from, to } of view.visibleRanges) {
    const first = state.doc.lineAt(from);
    const last = state.doc.lineAt(to);
    const firstKind = getLineKind(state, first);
    // A blank line has no syntax node, so it may sit inside a block too.
    const isMaybeInside = firstKind === "code" || firstKind === "end" || (firstKind === null && first.text.trim() === "");
    let open = isMaybeInside ? findOpenBlockAbove(state, first.number) : null;
    for (let n = first.number; n <= last.number; n++) {
      const line = state.doc.line(n);
      const kind = getLineKind(state, line);
      if (kind === "begin") open = readOpeningFence(line);
      else if (kind === "end" && open) {
        addBlockMarks(builder, core, state, open, n - 1, from, markedThrough, missingGrammars);
        open = null;
      }
    }
    // A block that runs past the viewport is tokenized up to the last visible line.
    if (open) addBlockMarks(builder, core, state, open, last.number, from, markedThrough, missingGrammars);
    markedThrough = last.number;
  }
  if (missingGrammars.size > 0) onNeedGrammars(missingGrammars);
  return builder.finish();
}

export const editorHighlighter = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    isDestroyed = false;

    constructor(private view: EditorView) {
      this.decorations = buildDecorations(view, (grammars) => this.loadMissing(grammars));
      if (!highlighter) {
        void loadHighlighter().then(() => {
          if (!this.isDestroyed) view.dispatch({ effects: refreshEffect.of(null) });
        }).catch(() => undefined);
      }
    }

    loadMissing(grammars: Set<string>): void {
      const core = highlighter;
      if (!core) return;
      for (const grammar of grammars) {
        void ensureGrammarLoaded(core, grammar).then((loaded) => {
          if (loaded && !this.isDestroyed) this.view.dispatch({ effects: refreshEffect.of(null) });
        }).catch(() => undefined);
      }
    }

    update(update: ViewUpdate): void {
      const isRefresh = update.transactions.some((tr) => tr.effects.some((effect) => effect.is(refreshEffect)));
      if (update.docChanged || update.viewportChanged || isRefresh || syntaxTree(update.startState) !== syntaxTree(update.state)) {
        this.decorations = buildDecorations(update.view, (grammars) => this.loadMissing(grammars));
      }
    }

    destroy(): void {
      this.isDestroyed = true;
    }
  },
  { decorations: (plugin) => plugin.decorations },
);
