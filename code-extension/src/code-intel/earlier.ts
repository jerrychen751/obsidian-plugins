import type { SnippetLanguage } from './fences';
import { blankElseBranches, blankLiterals, countOpenBrackets, type Item, splitItems } from './items';

// The code of a C, C++ or CUDA block, or of the body of a class in it.
export interface NativeCode {
    language: SnippetLanguage;
    lines: string[];
    // The same lines without comments, literals, and all but the first branch of each conditional.
    blankedLines: string[];
    items: Item[];
    // The items that later code can use, by each name that they declare.
    definitions: Map<string, Item[]>;
}

// What a block uses of the blocks above it.
export interface BorrowedCode {
    items: Item[];
    // Stand behind the #include lines of the block, in this order.
    lines: string[];
    // The same without comments and literals.
    blanked: string;
    // Whether the lines end inside of a class, which the block then goes on with.
    isInClass: boolean;
    // Whether the lines take the standard headers for granted.
    needsHeaders: boolean;
}

interface Definition {
    source: NativeCode;
    item: Item;
}

interface Excerpt {
    lines: string[];
    blanked: string;
}

interface ClassCode {
    // The lines up to the opening brace.
    head: Excerpt;
    members: NativeCode;
}

const OPERATOR_NAME = 'operator_';

function createNativeCode(lines: string[], blankedLines: string[], language: SnippetLanguage): NativeCode {
    const items = splitItems(blankedLines, language);
    const definitions = new Map<string, Item[]>();
    for (const item of items) {
        // Code that was cut off would take in all that follows it.
        if (item.declared.length === 0 || item.declared.includes('main') || countOpenBrackets(item.code) !== 0) continue;
        for (const name of new Set(item.declared)) definitions.set(name, [...definitions.get(name) ?? [], item]);
    }
    return { language, lines, blankedLines, items, definitions };
}

export function readNativeCode(lines: string[], language: SnippetLanguage): NativeCode {
    return createNativeCode(lines, blankElseBranches(blankLiterals(lines.join('\n')).split('\n')), language);
}

export function hasInclude(blanked: string): boolean {
    return /^[ \t]*(?:#\s*include\b|import\s)/m.test(blanked);
}

// Finds the names that code takes from elsewhere, and some of its own. In C, those of a struct, union, or enum start with "struct ", as in the names that an item declares.
function findUsedNames(blanked: string, language: SnippetLanguage): Set<string> {
    const code = blanked.replace(/^[ \t]*#\s*include\b.*/gm, '').replace(/\bthis\s*->/g, ' ').replace(/(?:\.|->|::)\s*~?[A-Za-z_]\w*/g, ' ');
    return new Set([...code.matchAll(/\b(?:(struct|union|enum)\s+)?([A-Za-z_]\w*)/g)].map(([, key, name = '']) => (key !== undefined && language === 'c' ? `struct ${name}` : name)));
}

// Tells whether code declares a name somewhere inside of it, such as a parameter. An operator with a space on both sides is no part of a type.
function declaresInside(blanked: string, name: string): boolean {
    const declarations = blanked.matchAll(new RegExp(`(\\w+|[\\w>*&\\]]>)(?:[*&]+\\s*|\\s+[*&]*)${name}\\b`, 'g'));
    return [...declarations].some(([, type = '']) => !/^(?:return|else|do|delete|new|throw|goto|case|sizeof|not|and|or|co_\w+)$/.test(type)) || new RegExp(`\\bauto\\s*&*\\s*\\[[^\\]]*\\b${name}\\b`).test(blanked);
}

function isFunction({ kind, code, declared: [name, ...others] }: Item): boolean {
    return kind !== 'directive' && name !== undefined && others.length === 0 && new RegExp(`\\b${name}\\s*\\(`).test(code.split('{')[0] ?? '');
}

// Finds the first pair of braces that is in no other brackets.
function findBody(blanked: string): { start: number; end: number } | undefined {
    let start = -1;
    let depth = 0;
    for (let i = 0; i < blanked.length; i++) {
        const char = blanked.charAt(i);
        if (char === '{' && depth === 0) start = i;
        if ('([{'.includes(char)) depth++;
        else if (')]}'.includes(char)) depth--;
        if (start >= 0 && depth === 0) return { start, end: i };
    }
    return undefined;
}

// Finds where an item can end early, because the code that uses it does not need the rest.
function findCut(item: Item, blanked: string, language: SnippetLanguage): number | undefined {
    // Outside of a function, C takes a call for the declaration of what it calls, so a variable comes without a value that has one.
    if (language === 'c' && item.kind === 'statement' && item.declared.length === 1 && blanked.includes('=')) return blanked.indexOf('=');
    const body = isFunction(item) ? findBody(blanked) : undefined;
    // With more code behind it, it is not the body. Callers need that of an auto function for its type, and that of a constexpr one for its value.
    return body && blanked.slice(body.end + 1).trim() === '' && !/\b(?:auto|constexpr|consteval)\b/.test(blanked.slice(0, body.start)) ? body.start : undefined;
}

// Takes an item out of its block. A function comes without its body, so an edit in there leaves the blocks below as they are.
function readExcerpt({ source: { language, lines, blankedLines }, item }: Definition): Excerpt {
    const blanked = blankedLines.slice(item.from, item.to).join('\n');
    const cut = findCut(item, blanked, language);
    if (cut === undefined) return { lines: lines.slice(item.from, item.to), blanked };
    const head = blanked.slice(0, cut);
    const above = head.split('\n');
    const width = above.pop()?.length ?? 0;
    const last = item.from + above.length;
    // The semicolon has a line of its own, since the one above may end with a comment.
    return { lines: [...lines.slice(item.from, last), lines[last]?.slice(0, width) ?? '', ';'], blanked: `${head}\n;` };
}

// Many blocks look at the same class.
const classes = new WeakMap<Item, ClassCode | null>();

// Reads a class whose first and last line hold no members.
function readClass({ source: { language, lines, blankedLines }, item }: Definition): ClassCode | null {
    const known = classes.get(item);
    if (known !== undefined) return known;
    const [head, key] = /^\s*(?:template\s*<[^{};]*>\s*)?(class|struct)\s[^{};()]*\{[ \t]*(?=\n)/.exec(blankedLines.slice(item.from, item.to).join('\n')) ?? [];
    const from = item.from + (head?.split('\n').length ?? 0);
    let to = item.to - 1;
    while (to > from && blankedLines[to]?.trim() === '') to--;
    let found: ClassCode | null = null;
    if (head !== undefined && /^\s*\}\s*;?\s*$/.test(blankedLines[to] ?? '')) {
        const members = createNativeCode(lines.slice(from, to), blankedLines.slice(from, to), language);
        // The members of a plain record, such as the next of a list node, are of no use without an object, so their bare name is a mistake.
        if (key === 'class' || members.items.some(isFunction)) found = { head: { lines: lines.slice(item.from, from), blanked: head }, members };
    }
    classes.set(item, found);
    return found;
}

// Finds the nearest class that has one of the members which a block uses without an object. Such a block shows more of that class.
function findOpenClass(own: NativeCode, ownCode: string, usedNames: Set<string>, missingNames: string[], earlier: NativeCode[]): (Definition & ClassCode) | undefined {
    const isPartOfClass = own.language !== 'c' && missingNames.length > 0 && countOpenBrackets(ownCode) === 0
        && own.items.every(({ kind, code, declared }) => !declared.includes('main') && (kind !== 'top' || /^\s*#\s*include\b/.test(code)) && !/^\s*(?:inline\s+)?(?:namespace|extern)\b/.test(code));
    if (!isPartOfClass) return undefined;
    const isTemplate = /\btemplate\b/.test(ownCode);
    for (const source of [...earlier].reverse()) {
        for (const item of [...source.items].reverse()) {
            // Code that names the class is outside of it. A template inside of a template would hide its parameters.
            if (item.kind !== 'definition' || item.declared.length !== 1 || usedNames.has(item.declared[0]!) || !source.definitions.has(item.declared[0]!) || (isTemplate && /^\s*template\b/.test(item.code))) continue;
            const found = readClass({ source, item });
            if (found && missingNames.some((name) => found.members.definitions.has(name))) return { source, item, ...found };
        }
    }
    return undefined;
}

// Announces the types that a definition uses and that come only below it: those of the block itself, and those that use the definition in turn.
function announceTypes(definitions: (Definition & Excerpt & { names: Set<string> })[], others: Item[], language: SnippetLanguage): string[] {
    const announcements = new Map([...definitions.map(({ item }) => item), ...others].flatMap(({ code }) => {
        const [, key = '', name] = /^\s*(?:typedef\s+)?(struct|class|union)\s+(\w+)[^;(){}=]*\{/.exec(code) ?? [];
        return name === undefined ? [] : [[language === 'c' ? `struct ${name}` : name, `${key} ${name};`]];
    }));
    return definitions.flatMap(({ item, names, lines }) => {
        for (const name of item.declared) announcements.delete(name);
        const needed = [...names].flatMap((name) => announcements.get(name) ?? []);
        for (const name of names) announcements.delete(name);
        return [...needed, ...lines];
    });
}

function readIncludes({ lines, blankedLines }: NativeCode): string[] {
    return lines.flatMap((line, i) => (/^\s*#\s*include\b/.test(blankedLines[i] ?? '') ? /[<"][^<>"]+[>"]/.exec(line)?.[0] ?? [] : []));
}

// Finds what a block uses of the blocks above it, nearest first, together with what that uses in turn.
export function borrowCode(own: NativeCode, earlier: NativeCode[]): BorrowedCode {
    if (earlier.length === 0) return { items: [], lines: [], blanked: '', isInClass: false, needsHeaders: false };
    const { language } = own;
    const ownCode = own.blankedLines.join('\n');
    const ownNames = new Set(own.items.flatMap(({ declared }) => declared));
    const usedNames = findUsedNames(ownCode, language);
    // A macro would also replace a variable or a member of the same name.
    const isInTheWay = (name: string) => declaresInside(ownCode, name) || new RegExp(`(?:\\.|->|::)\\s*${name}\\b`).test(ownCode);
    const canBorrow = ({ kind, declared }: Item) => !declared.some((name) => ownNames.has(name) || (kind === 'directive' && isInTheWay(name)));

    // The definitions of each name that was looked up. All overloads of a function in the nearest block count.
    const found = new Map<string, Definition[]>();
    const find = (name: string, last: NativeCode | undefined): Definition[] => {
        const known = found.get(name);
        if (known) return known;
        let definitions: Definition[] = [];
        for (let i = last ? earlier.indexOf(last) : earlier.length - 1; i >= 0 && definitions.length === 0; i--) {
            const source = earlier[i]!;
            definitions = (source.definitions.get(name) ?? []).filter((item) => canBorrow(item) && !item.declared.some((other) => found.get(other)?.length)).map((item) => ({ source, item }));
        }
        found.set(name, definitions);
        for (const { item } of definitions) for (const other of item.declared) if (!found.has(other)) found.set(other, definitions);
        return definitions;
    };
    // What the block itself uses goes before what is only used by that.
    const direct = [...usedNames].filter((name) => !ownNames.has(name)).flatMap((name) => find(name, undefined));
    const missingNames = [...usedNames].filter((name) => !ownNames.has(name) && !found.get(name)?.length && !declaresInside(ownCode, name));
    const openClass = findOpenClass(own, ownCode, usedNames, missingNames, earlier);

    // Each definition stands behind those that it uses.
    const borrowed = new Map<Item, Definition & Excerpt & { names: Set<string> }>();
    const visited = new Set<Item>(openClass ? [openClass.item] : []);
    const borrow = (definition: Definition): void => {
        if (visited.has(definition.item)) return;
        visited.add(definition.item);
        const excerpt = readExcerpt(definition);
        const names = findUsedNames(excerpt.blanked, language);
        for (const name of names) if (!definition.item.declared.includes(name)) find(name, definition.source).forEach(borrow);
        borrowed.set(definition.item, { ...definition, ...excerpt, names });
    };
    direct.forEach(borrow);

    // The class goes without its end, and without what the block defines itself.
    let start: Excerpt = { lines: [], blanked: '' };
    if (openClass) {
        const { source, head, members } = openClass;
        const excerpts = members.items.filter(({ declared }) => !declared.some((name) => ownNames.has(name))).map((item) => readExcerpt({ source: members, item }));
        start = { lines: [...head.lines, ...excerpts.flatMap(({ lines }) => lines), 'public:'], blanked: [head.blanked, ...excerpts.map(({ blanked }) => blanked)].join('\n') };
        for (const name of findUsedNames(start.blanked, language)) find(name, source).forEach(borrow);
    }
    // Nothing names an operator, so those of a borrowed type come along with it.
    const types = new Set([...borrowed.values()].filter(({ item }) => item.kind === 'definition').flatMap(({ item }) => item.declared));
    for (const source of types.size > 0 ? earlier : []) {
        for (const item of source.definitions.get(OPERATOR_NAME) ?? []) if (canBorrow(item) && (item.code.match(/\w+/g) ?? []).some((name) => types.has(name))) borrow({ source, item });
    }

    const definitions = [...borrowed.values()];
    const sources = new Set([...definitions, ...(openClass ? [openClass] : [])].map(({ source }) => source));
    const includes = new Set([...sources].flatMap(readIncludes));
    // Without an #include above them, these names stand for the standard headers.
    const headerNames = language === 'c' ? /\b(?:bool|FILE|NULL|\w+_t)\b/ : /\bstd\s*::|\b\w+_t\b/;
    const excerpts = [...definitions, ...(openClass ? [{ ...openClass, ...start }] : [])];
    return {
        items: definitions.map(({ item }) => item),
        lines: [
            ...[...includes].flatMap((name) => [`#if __has_include(${name})`, `#include ${name}`, '#endif']),
            ...announceTypes(definitions, openClass ? [openClass.item] : own.items, language),
            ...start.lines,
        ],
        blanked: excerpts.map(({ blanked }) => blanked).join('\n'),
        isInClass: openClass !== undefined,
        needsHeaders: excerpts.some(({ source, blanked }) => headerNames.test(blanked) && !hasInclude(source.blankedLines.join('\n'))),
    };
}
