import { type BorrowedCode, borrowCode, hasInclude, type NativeCode, readNativeCode } from './earlier';
import { type CodeBlock, findCodeBlocks, type SnippetExtension, type SnippetLanguage, type SourceLine } from './fences';
import { blankLiterals, countOpenBrackets, DEVICE_VARIABLES, type Item, type ItemKind } from './items';

export interface Position {
    line: number;
    character: number;
}

export interface Range {
    start: Position;
    end: Position;
}

// A line without a source was added here and has no place in the note.
interface VirtualLine {
    text: string;
    source?: { block: number; line: number; character: number };
    // How many characters were added in front of the code.
    addedLength?: number;
    // It comes from a block above, where its own mistakes are shown.
    isBorrowed?: boolean;
}

// The file that a language server sees in place of one block, or of all Python blocks of a note.
export interface VirtualDocument {
    language: SnippetLanguage;
    extension: SnippetExtension;
    text: string;
    lines: VirtualLine[];
    // The first line inside the wrapper function, when the code needed one.
    wrapperStart?: number;
}

export const WRAPPER_NAME = '__md_snippet__';
// Stands before the names of a header that the snippet uses for something of its own.
export const SYSTEM_PREFIX = '__system_';

// Blocks without any #include are excerpts that take these for granted. Without them every printf and std::vector would count as unknown.
const HEADERS_C = ['arpa/inet', 'assert', 'ctype', 'dirent', 'errno', 'fcntl', 'float', 'inttypes', 'limits', 'math', 'netdb', 'poll', 'pthread', 'semaphore', 'signal', 'stdarg', 'stdatomic', 'stdbool', 'stddef', 'stdint', 'stdio', 'stdlib', 'string', 'sys/mman', 'sys/socket', 'sys/stat', 'sys/time', 'sys/types', 'sys/wait', 'time', 'unistd'];
const OPTIONAL_HEADERS_C = new Set(['arpa/inet.h', 'dirent.h', 'netdb.h', 'poll.h', 'pthread.h', 'semaphore.h', 'sys/mman.h', 'sys/socket.h', 'sys/time.h', 'sys/wait.h', 'unistd.h']);
const HEADERS_CPP = ['algorithm', 'any', 'array', 'atomic', 'barrier', 'bit', 'bitset', 'cassert', 'cctype', 'cerrno', 'cfloat', 'charconv', 'chrono', 'climits', 'cmath', 'compare', 'complex', 'concepts', 'condition_variable', 'coroutine', 'csignal', 'cstdarg', 'cstddef', 'cstdint', 'cstdio', 'cstdlib', 'cstring', 'ctime', 'deque', 'exception', 'expected', 'filesystem', 'format', 'fstream', 'functional', 'future', 'initializer_list', 'iomanip', 'iostream', 'iterator', 'latch', 'limits', 'list', 'map', 'memory', 'mutex', 'new', 'numbers', 'numeric', 'optional', 'print', 'queue', 'random', 'ranges', 'ratio', 'regex', 'semaphore', 'set', 'shared_mutex', 'source_location', 'span', 'sstream', 'stack', 'stdexcept', 'string', 'string_view', 'system_error', 'thread', 'tuple', 'type_traits', 'typeinfo', 'unordered_map', 'unordered_set', 'utility', 'variant', 'vector'];
const OPTIONAL_HEADERS_CPP = new Set(['expected', 'print']);

function wrapCode(lines: VirtualLine[], { language, blankedLines, items }: NativeCode, borrowedItems: Item[]): { lines: VirtualLine[]; wrapperStart?: number } {
    const depth = countOpenBrackets(blankedLines.join('\n').replace(/^[ \t]*#(?:\\\n|[^\n])*/gm, ''));
    // More closing than opening brackets means a cut-off end of something, which no wrapper can complete.
    if (depth < 0) return { lines };

    const deviceFunctions = new Set([...borrowedItems, ...items].filter(({ code }) => /\b__device__\b/.test(code) && !/\b__host__\b/.test(code)).flatMap(({ names }) => names));
    const isDeviceCall = (code: string) => [...code.matchAll(/\b(\w+)\s*\(/g)].some(([, name = '']) => deviceFunctions.has(name));
    // Outside a function, only host code can give a variable its value.
    for (const item of items) if (item.kind === 'declaration' && isDeviceCall(item.code)) item.kind = 'statement';
    const hasKind = (...kinds: ItemKind[]) => items.some(({ kind }) => kinds.includes(kind));
    if (!hasKind('statement') && (hasKind('definition') || !hasKind('declaration'))) return { lines };
    if (depth > 0 && items.at(-1)?.kind === 'definition') return { lines };

    // Code outside the wrapper takes the declarations above it along that it uses, and an #include the directives that may configure it.
    const outside = new Set<Item>();
    const usedNames = new Set<string>();
    const macros = new Map<string, string>();
    for (const { kind, code, names } of items) if (kind === 'directive') for (const name of names) macros.set(name, `${macros.get(name) ?? ''} ${code}`);
    let isAboveInclude = false;
    for (const item of [...items].reverse()) {
        const { kind, code, names } = item;
        if (kind === 'statement') continue;
        if (kind !== 'top' && kind !== 'definition' && !names.some((name) => usedNames.has(name)) && !(kind === 'directive' && isAboveInclude)) continue;
        outside.add(item);
        const used: string[] = code.match(/\w+/g) ?? [];
        for (const name of used) {
            if (usedNames.has(name)) continue;
            usedNames.add(name);
            // What a macro uses counts where the macro is used.
            used.push(...(macros.get(name)?.match(/\w+/g) ?? []));
        }
        isAboveInclude ||= /#\s*include\b/.test(code);
    }
    const takeLines = (wanted: Item[]) => wanted.flatMap(({ from, to }) => lines.slice(from, to));
    const hoisted = takeLines(items.filter((item) => outside.has(item)));
    const wrapped = items.filter((item) => !outside.has(item));

    const bare = wrapped.map(({ code }) => code).join('\n');
    // Nearly every function with a name such as __popc or __threadfence is for the device, except for what belongs to the compiler.
    const isDeviceUsed = DEVICE_VARIABLES.test(bare) || /\bclock64\s*\(|\b__(?!builtin_|attribute__|asm|typeof|alignof|extension__)\w+\s*\(/.test(bare) || isDeviceCall(bare);
    const isDevice = language === 'cuda' && (/\b(?:atomic(?:Add|Sub|Exch|Min|Max|Inc|Dec|CAS|And|Or|Xor)|__shfl_\w+|__shared__|__ldg|__(?:ballot|any|all)_sync|__syncwarp)\b/.test(bare)
        || (isDeviceUsed && !/\bcuda[A-Z]\w*\s*\(|<<<|\bstd\s*::\s*(?:cout|cerr|vector|string)\b/.test(bare)));
    return {
        lines: [
            ...hoisted,
            { text: `${isDevice ? '__device__ ' : ''}void ${WRAPPER_NAME}() {` },
            ...takeLines(wrapped),
            // Without a closing brace of its own, the snippet's missing brace is reported in the snippet.
            ...(depth > 0 ? [] : [{ text: '}' }]),
        ],
        wrapperStart: hoisted.length + 1,
    };
}

function toVirtualLines(lines: SourceLine[], block: number): VirtualLine[] {
    return lines.map(({ text, line, character }) => ({ text, source: { block, line, character } }));
}

function createDocument({ language, extension }: CodeBlock, lines: VirtualLine[], wrapperStart?: number): VirtualDocument {
    return { language, extension, text: lines.map(({ text }) => text).join('\n'), lines, ...(wrapperStart === undefined ? {} : { wrapperStart }) };
}

// Finds the names that a block of C gives to types, constants and functions of its own.
function findOwnNames(blanked: string): string[] {
    const code = blanked.replace(/^[ \t]*#(?:\\\n|[^\n])*/gm, '');
    const findNames = (pattern: RegExp) => [...code.matchAll(pattern)].map(([, name = '']) => name);
    const types = findNames(/\b(?:struct|union|enum)\s+(\w+)\s*[{;]/g);
    const aliases = [...findNames(/\btypedef\b[^;{}]*?(\w+)\s*;/g), ...findNames(/\}[\s*]*([a-z_]\w*)\s*[;,]/gi)];
    const constants = findNames(/\benum(?:\s+\w+)?\s*\{([^}]*)/g).flatMap((list) => list.split(',')).flatMap((constant) => /[a-z_]\w*/i.exec(constant)?.[0] ?? []);
    const functions = findNames(/(?:^|[;{}])\s*(?:(?!(?:return|else|do|goto|case)\b)\w+[\s*]+)+([a-z_]\w*)\s*\((?:[^()]|\([^()]*\))*\)\s*(?:__attribute__\s*\(\([^;{]*\)\)\s*)?(?=[{;])/gi);
    // A header can have a struct of the same name that the snippet needs, as in "int stat(const char *path, struct stat *buf)".
    const names = [...types, ...[...aliases, ...constants, ...functions].filter((name) => !new RegExp(`\\b(?:struct|union)\\s+${name}\\b`).test(code))];
    // A keyword can stand where a name is expected, as in "int count __attribute__((unused))" or behind the bracket in "} return;".
    return names.filter((name) => !/^(?:break|continue|return|volatile|__\w+)$/.test(name));
}

// Finds the names for which a snippet does not want a macro of a header: those of its own macros, and in C, where a struct holds no code, of the members of its structs.
function findPlainNames(blanked: string, language: SnippetLanguage): string[] {
    const bodies = language !== 'c' ? [] : [...blanked.matchAll(/\b(?:struct|union)(?:\s+\w+)?\s*\{((?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*)\}/g)].map(([, body = '']) => body.replace(/\)\s*\([^()]*\)/g, ')').replace(/[=:][^,;{}]*/g, ';'));
    const members = bodies.flatMap((body) => [...body.matchAll(/\b([a-z_]\w*)\s*(?:\[[^\]]*\]\s*)*[;,]|\(\s*\*\s*(\w+)\s*\)/gi)].map(([, name = '', pointer = name]) => pointer));
    // A macro below an #if may belong to another system.
    const macros = [...blanked.replace(/^[ \t]*#[ \t]*if[^]*?^[ \t]*#[ \t]*endif/gm, '').matchAll(/^[ \t]*#[ \t]*define[ \t]+(\w+)/gm)].map(([, name = '']) => name);
    return [...members, ...macros];
}

// Puts what the block uses of the blocks above it behind the #include lines at its start.
function addBorrowedCode({ lines, wrapperStart }: ReturnType<typeof wrapCode>, borrowed: BorrowedCode): ReturnType<typeof wrapCode> {
    if (borrowed.lines.length === 0) return { lines, wrapperStart };
    const outsideCount = wrapperStart === undefined ? lines.length : wrapperStart - 1;
    let at = blankLiterals(lines.slice(0, outsideCount).map(({ text }) => text).join('\n')).split('\n').findLastIndex((text) => /^\s*#\s*include\b/.test(text)) + 1;
    // An #include can stand in a conditional.
    while (at > 0 && at < outsideCount && /^\s*(?:#\s*endif\b.*)?$/.test(lines[at]?.text ?? '')) at++;
    return {
        lines: [
            ...lines.slice(0, at),
            ...borrowed.lines.map((text) => ({ text, isBorrowed: true })),
            ...lines.slice(at),
            ...(borrowed.isInClass ? [{ text: '};' }] : []),
        ],
        wrapperStart: wrapperStart && wrapperStart + borrowed.lines.length,
    };
}

function buildNativeDocument(block: CodeBlock, own: NativeCode, earlier: NativeCode[]): VirtualDocument {
    const { language, lines } = block;
    const borrowed = borrowCode(own, earlier);
    const ownBlanked = blankLiterals(lines.map(({ text }) => text).join('\n'));
    const blanked = `${borrowed.blanked}\n${ownBlanked}`;
    const wrapped = addBorrowedCode(wrapCode(toVirtualLines(lines, 0), own, borrowed.items), borrowed);
    const added: string[] = [];
    if (!hasInclude(ownBlanked) || borrowed.needsHeaders) {
        // Next to those of CUDA, the C++ headers make a check three times as slow.
        const needsCpp = language === 'cpp' || (language === 'cuda' && /\bstd\b/.test(blanked));
        // The headers are not in the snippet, so it may use their names for something else. C++ has most of them in a namespace.
        const ownNames = new Set(language === 'c' ? findOwnNames(blanked) : []);
        const optionalHeaders = needsCpp ? OPTIONAL_HEADERS_CPP : OPTIONAL_HEADERS_C;
        const headers = (needsCpp ? HEADERS_CPP : HEADERS_C.map((name) => `${name}.h`)).flatMap((name) =>
            (optionalHeaders.has(name) ? [`#if __has_include(<${name}>)`, `#include <${name}>`, '#endif'] : [`#include <${name}>`]));
        added.push(
            ...[...ownNames].map((name) => `#define ${name} ${SYSTEM_PREFIX}${name}`),
            ...headers,
            ...new Set([...ownNames, ...findPlainNames(blanked, language)].map((name) => `#undef ${name}`)),
        );
    }
    return createDocument(block, [...added.map((text) => ({ text })), ...wrapped.lines], wrapped.wrapperStart && added.length + wrapped.wrapperStart);
}

// The server does not look at code behind a raise, a return, an exit, or an endless loop, which would leave out all blocks below. Here these depend on a condition.
function keepRunning(lines: VirtualLine[]): VirtualLine[] {
    const result: VirtualLine[] = [];
    let loop: VirtualLine[] | undefined;
    const endLoop = (next: string) => {
        const code = loop?.map(({ text }) => text).join('\n') ?? '';
        const indent = /^[ \t]+(?=[^\s#])/m.exec(code)?.[0];
        // A bracket or string that is still open would take in the added line.
        const isOpen = /'''|"""/.test(code) || /^[)\]}]/.test(next);
        if (indent && !isOpen) result.push({ text: `${indent}if input(): break` });
        loop = undefined;
    };
    for (const line of lines) {
        if (loop && /^[^\s#]/.test(line.text)) endLoop(line.text);
        loop?.push(line);
        if (/^while (?:True|1)\s*:\s*(?:#.*)?$/.test(line.text)) loop = [];
        const added = /^(?:(?:raise|return|break|continue)\b|assert False\b|(?:sys\.|os\._)?exit\(|os\.abort\(|quit\()/.test(line.text) ? 'if input(): ' : '';
        result.push(added === '' ? line : { ...line, text: added + line.text, addedLength: added.length });
    }
    if (loop) endLoop('');
    return result;
}

function buildPythonDocument(first: CodeBlock, others: CodeBlock[]): VirtualDocument {
    return createDocument(first, [first, ...others].flatMap((block, i) => [
        // This line keeps a block that ends in the middle of a definition from reporting its error in the next block.
        ...(i > 0 ? [{ text: '...' }] : []),
        ...(i < others.length ? keepRunning(toVirtualLines(block.lines, i)) : toVirtualLines(block.lines, i)),
    ]));
}

// Makes a list of an excerpt that is only objects, one below the other, which would count as blocks of statements.
function joinObjects(lines: VirtualLine[]): VirtualLine[] {
    const code = blankLiterals(lines.map(({ text }) => text).join('\n'));
    const isObject = (part: string) => /^\{\s*(?:[\w$.]+\s*,\s*)*[\w$]*\s*:[^]*\}$/.test(part) && countOpenBrackets(part.slice(1, -1)) >= 0;
    if (!code.trim().split(/(?<=\})\s*\n(?=\{)/).every(isObject)) return lines;
    let previous = '';
    const blanked = code.split('\n').map((line) => line.trimEnd());
    const joined = lines.flatMap((line, i) => {
        const isNext = previous.endsWith('}') && blanked[i]?.startsWith('{');
        previous = blanked[i] || previous;
        return isNext ? [{ text: ',' }, line] : [line];
    });
    return [{ text: '[' }, ...joined, { text: ']' }];
}

export function buildVirtualDocuments(note: string, isPythonJoined: boolean): VirtualDocument[] {
    const blocks = findCodeBlocks(note);
    const python = blocks.filter(({ language }) => language === 'python');
    const nativeBlocks: NativeCode[] = [];
    const documents = blocks.filter(({ language }) => language !== 'python').map((block) => {
        const { language } = block;
        if (language === 'cuda' || language === 'cpp' || language === 'c') {
            const own = readNativeCode(block.lines.map(({ text }) => text), language);
            // CUDA is C++ with more in it.
            const earlier = nativeBlocks.filter((other) => other.language === language || (language === 'cuda' && other.language === 'cpp'));
            nativeBlocks.push(own);
            return buildNativeDocument(block, own, earlier);
        }
        return createDocument(block, joinObjects(toVirtualLines(block.lines, 0)));
    });
    const [first, ...others] = python;
    if (!first) return documents;
    return [...documents, ...(isPythonJoined ? [buildPythonDocument(first, others)] : python.map((block) => buildPythonDocument(block, [])))];
}

export function toVirtualPosition({ lines }: VirtualDocument, { line, character }: Position): Position | null {
    const virtualLine = lines.findIndex(({ source }) => source?.line === line);
    const found = lines[virtualLine];
    if (!found?.source) return null;
    const { addedLength = 0 } = found;
    const column = character - found.source.character + addedLength;
    return column < addedLength || column > found.text.length ? null : { line: virtualLine, character: column };
}

export function toNotePosition({ lines }: VirtualDocument, { line, character }: Position): Position | null {
    const found = lines[line];
    const addedLength = found?.addedLength ?? 0;
    if (!found?.source || character < addedLength || character > found.text.length) return null;
    return { line: found.source.line, character: found.source.character + character - addedLength };
}

// A range that runs over several lines ends where its lines stop following each other in the note, so it never covers prose or a fence.
export function toNoteRange(document: VirtualDocument, { start, end }: Range): Range | null {
    const from = toNotePosition(document, start);
    if (!from) return null;
    if (end.line === start.line) {
        const to = toNotePosition(document, end);
        return to && { start: from, end: to };
    }
    let last = start.line;
    while (last < end.line && document.lines[last + 1]?.source?.line === from.line + last + 1 - start.line) last++;
    if (last === end.line && end.character === 0) last--;
    const lastLine = document.lines[last];
    if (!lastLine) return null;
    const to = toNotePosition(document, { line: last, character: last === end.line ? end.character : lastLine.text.length });
    return to && { start: from, end: to };
}

// Whether a position is in no function, block, loop, or lambda of the snippet itself.
export function isOutermost({ lines, wrapperStart = 0 }: VirtualDocument, { line, character }: Position): boolean {
    const first = line < wrapperStart ? 0 : wrapperStart;
    const before = lines.slice(first, line + 1).map(({ text }, i) => (first + i === line ? text.slice(0, character) : text)).join('\n');
    return countOpenBrackets(blankLiterals(before)) === 0;
}
