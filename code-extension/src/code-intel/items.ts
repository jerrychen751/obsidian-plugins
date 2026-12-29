import type { SnippetLanguage } from './fences';

// Replaces comments, strings, and character literals with spaces of the same length, so that brackets and semicolons can be counted. A quote mark inside a number, as in 1'000, is no literal.
export function blankLiterals(code: string): string {
    return code.replace(/\/\/(?:\\\n|[^\n])*|\/\*[\s\S]*?(?:\*\/|$)|\b(?:u8|[uUL])?R"([^()\\\s]{0,16})\([\s\S]*?(?:\)\1"|$)|"(?:\\[\s\S]|[^"\\\n])*"?|`(?:\\[\s\S]|[^`\\])*`?|'(?<!\b\d[\w']{0,40}')(?:\\[\s\S]|[^'\\\n])*'?/g, (literal) => literal.replace(/[^\n]/g, ' '));
}

// Of a conditional such as #if, only the first branch counts, because every branch may open the same brace.
export function blankElseBranches(lines: string[]): string[] {
    let nesting = 0;
    let skippedNesting = 0;
    return lines.map((line) => {
        const directive = /^\s*#\s*(\w+)/.exec(line)?.[1] ?? '';
        if (directive.startsWith('if')) nesting++;
        else if (directive.startsWith('el') && skippedNesting === 0) skippedNesting = nesting;
        const isEnd = directive === 'endif' && nesting === skippedNesting;
        const isSkipped = skippedNesting > 0 && !isEnd;
        if (isEnd) skippedNesting = 0;
        if (directive === 'endif') nesting--;
        return isSkipped ? '' : line;
    });
}

// Stops at the first closing bracket that has no opening one, with a negative number.
export function countOpenBrackets(blanked: string, depth = 0): number {
    for (const char of blanked) {
        if ('([{'.includes(char)) depth++;
        else if (')]}'.includes(char)) depth--;
        if (depth < 0) return depth;
    }
    return depth;
}

// From strict to loose: a 'statement' is only valid inside a function, a 'definition' (which has a body) and 'top' code only outside, and the others in both places.
const ITEM_KINDS = ['statement', 'definition', 'top', 'declaration', 'directive'] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];

// A whole-line piece of a block.
export interface Item {
    kind: ItemKind;
    code: string;
    // The names that it declares, and possibly a few more.
    names: string[];
    // The names that code below it can use. In C, those of a struct, union, or enum are apart from all others and start with "struct ".
    declared: string[];
    // Line numbers within the block. The end is exclusive.
    from: number;
    to: number;
}

export const DEVICE_VARIABLES = /\b(?:threadIdx|blockIdx|blockDim|gridDim)\b/;

function classifyPart(part: string, blanked: string, language: SnippetLanguage): ItemKind {
    if (/^(?:if|else|for|while|do|switch|case|default|try|catch|return|break|continue|goto|throw|delete|new|co_return|co_await|co_yield|asm|__asm__)\b/.test(part) || part.startsWith('{')) return 'statement';
    if (/^(?:template|namespace|inline namespace|extern ?\{\})/.test(part)) return 'definition';
    if (/^(?:using (?:namespace|enum|[\w:]+$)|concept|import|export|module)\b/.test(part)) return 'top';

    const type = /^(?:(?:typedef|static|const|constexpr|extern|inline|volatile) )*(?:struct|class|union|enum)\b[^=(]*?\{\}(.*)$/.exec(part);
    // "struct P p{1, 2}" has a body as well, but without a semicolon in it.
    const isVariable = /^(?:struct|union|enum) (?!class\b|struct\b)\w+ (?!final\b)\w+ ?\{\}/.test(part) && !/\{[^{}]*;/.test(blanked);
    if (type) return isVariable || type[1]?.includes('=') ? 'declaration' : 'definition';
    if (/^(?:using|typedef|static_assert)\b/.test(part)) return 'declaration';

    const functionHead = /^([^=]*?) ?\(\)[^=]*\{\}$/.exec(part)?.[1];
    // A macro such as FOR(i, n) { ... } looks like a definition without a return type.
    if (functionHead !== undefined && !/\b(?:if|for|while|switch)$/.test(functionHead) && (/[\w>][\s*&]+[~\w:]+$|::/.test(functionHead) || functionHead === 'main')) return 'definition';
    if (/^(?:static |inline |const |extern )*__(?:global|device|host|constant|managed)__\b/.test(part)) return 'top';
    if (/^(?:extern|inline|constinit|consteval)\b/.test(part)) return 'top';
    // A static function without its body, and the members of a class, which are defined outside of it.
    if (/^static\b[^={}]*\(\)(?: noexcept)?$|::~?\w+ ?\(\)[^={}]*= ?(?:default|delete)$|^(?:[\w:]+[\s*&]+)+\w+(?:::\w+)+ ?(?:=|\[\]|\{\}|$)/.test(part)) return 'top';

    // Values that only code inside a function can use.
    if (/\[\s*[&=]/.test(blanked) || (language === 'cuda' && DEVICE_VARIABLES.test(blanked))) return 'statement';
    if (language === 'c' && /^[^=]*=[\s\S]*?\b(?!(?:sizeof|[A-Z][A-Z_\d]*)\b)[A-Za-z_]\w*\s*\(|^[^=]*\[\s*[a-z]\w*\s*\]/.test(blanked)) return 'statement';
    const declaration = /^(?:(?:const|constexpr|static|volatile|register|thread_local|struct|class|enum|union|typename|__shared__|unsigned|signed|long|short) ){0,6}(?:::)?\w+(?:::\w+)*(?: (?:long|int|char|double|short|unsigned|signed|const)){0,4}(?: ?[*&]+ ?(?:(?:const|restrict|__restrict__|__restrict) )?| (?:__restrict__ )?)(?:\[\]|\w+|\(\)(?= ?\(\))) ?(?:[=,:]|\(\)|\[\]|\{\}|$)/;
    return declaration.test(part) ? 'declaration' : 'statement';
}

// Finds the names that a part gives to code below it. The part has nothing inside of its brackets, which only the whole code has.
function findDeclared(partText: string, blanked: string, language: SnippetLanguage): string[] {
    const part = partText.replace(/\brequires ?\(\) ?/, '');
    const alias = /^using (\w+) ?=|^using [\w:]+::(\w+)$|^(?:template )?concept (\w+)|^(?:inline )?namespace (\w+) ?\{/.exec(part);
    if (alias) return alias.slice(1).filter((name) => name !== undefined);
    // "struct P;" only announces a type, and these words start a statement.
    if (/^(?:struct|class|union|enum)(?: class)? \w+$|^(?:return|else|delete|new|goto|case|throw|using|friend|co_return|co_await|co_yield)\b/.test(part)) return [];

    const type = /^(?:\w+ )*?(?:struct|class|union|enum)(?: class| struct)?(?: (\w+))?(?: final)?(?: ?:(?!:)[^{}]*)? ?\{\}(.*)$/.exec(part);
    const constants = /^(?:typedef )?enum\b(?! class| struct)/.test(part) ? (/\benum\b[^{;]*\{([^}]*)/.exec(blanked)?.[1] ?? '').split(',').flatMap((constant) => /[A-Za-z_]\w*/.exec(constant)?.[0] ?? []) : [];
    const tag = type?.[1] === undefined ? [] : [language === 'c' ? `struct ${type[1]}` : type[1]];
    // The names in "int (*compare)(int)" and "auto [a, b]" are inside of brackets.
    const pointer = /^[\w:*& ]+ ?\(\) ?(?:\(\)|\[\])/.test(part) ? /\(\s*[*&]+\s*(?:const\s+)?(\w+)/.exec(blanked)?.[1] : undefined;
    if (pointer !== undefined) return [pointer];
    if (/^(?:const )?auto ?&* ?\[\]/.test(part)) return /\[([^\]]*)\]/.exec(blanked)?.[1]?.match(/\w+/g) ?? [];
    // The first name behind a type, and what follows it. Only a variable can have others behind a comma.
    const [, name, next = '', rest = ''] = /^(?:\w+(?:::\w+)*(?: ?[*&]+ ?| ))+([A-Za-z_]\w*) ?(\(\)|\[\]|\{\}|[,=]|:(?!:)|$)(.*)$/.exec(part) ?? [];
    const others = type ? type[2] ?? '' : next === '()' || name === undefined ? '' : `${next}${rest}`.replace(/^[^,]*/, '');
    const variables = others.split(',').flatMap((each) => /^[\s*&]*(?:const )?([A-Za-z_]\w*)/.exec(each)?.[1] ?? []);
    return [...tag, ...constants, ...(type || name === undefined ? [] : [name]), ...variables];
}

function classifyCode(blanked: string, language: SnippetLanguage): Pick<Item, 'kind' | 'names' | 'declared'> {
    // Empties every bracket pair, and adds the closing ones that a cut-off snippet lacks.
    let collapsed = '';
    const open: string[] = [];
    for (const char of blanked.trim()) {
        if ('([{'.includes(char)) {
            if (open.length === 0) collapsed += char;
            open.push(char === '(' ? ')' : char === '[' ? ']' : '}');
        } else if (')]}'.includes(char)) {
            const closer = open.pop();
            if (open.length === 0) collapsed += closer ?? char;
        } else if (open.length === 0) collapsed += char;
    }
    if (open[0]) collapsed += open[0];
    let flat = collapsed.replace(/\s+/g, ' ').slice(0, 600)
        .replace(/^(?:\[\] ?)+|\b(?:alignas|__attribute__) ?\(\) ?/g, '')
        .replace(/\boperator ?(?:\(\)|\[\]|[^\s\w(]+)/g, 'operator_')
        .replace(/\bdecltype ?\(\)/g, 'auto');
    // Template arguments go too, innermost first. The arrows of "<<" and "->" are not theirs.
    for (let previous = ''; flat !== previous;) {
        previous = flat;
        flat = flat.replace(/(?<!<) ?<(?!<)[^<>;]*(?<!-)>/g, '');
    }
    const parts = flat.split(';').map((part) => part.trim()).filter((part) => part !== '');
    const kinds = parts.map((part) => classifyPart(part, blanked, language));
    // The names of these are inside of brackets.
    const names = /\b(?:enum|typedef)\b|\bauto\s*(?:&+\s*)?\[|\(\s*\*/.test(blanked) ? blanked.match(/\w+/g) : parts.flatMap((part) => part.match(/[A-Za-z_]\w*(?= ?(?:[=,[({]|:(?!:)|$))/g) ?? []);
    return { kind: ITEM_KINDS.find((kind) => kinds.includes(kind)) ?? 'declaration', names: names ?? [], declared: parts.flatMap((part) => findDeclared(part, blanked, language)) };
}

// Cuts a block into whole-line pieces. Comments go with the code below them.
export function splitItems(lines: string[], language: SnippetLanguage): Item[] {
    const items: Item[] = [];
    // Where the code of the next item starts, after its comments.
    let start: number | undefined;
    let depth = 0;
    const push = (item: Pick<Item, 'kind' | 'names' | 'declared'>, code: string, to: number) => {
        items.push({ ...item, code, from: items.at(-1)?.to ?? 0, to });
        start = undefined;
        depth = 0;
    };
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? '';
        if (line.trim() === '') continue;
        const [, directive, name = ''] = (start === undefined && /^\s*#\s*(\w+)\s*(\w*)/.exec(line)) || [];
        const from = i;
        if (directive?.startsWith('if')) {
            for (let nesting = 1; nesting > 0 && i + 1 < lines.length;) {
                i++;
                const inner = /^\s*#\s*(\w+)/.exec(lines[i] ?? '')?.[1] ?? '';
                nesting += inner.startsWith('if') ? 1 : inner === 'endif' ? -1 : 0;
            }
            // What is in a nested conditional counts as if it were directly in this one.
            const inner = splitItems(lines.slice(from + 1, i).map((each) => (/^\s*#\s*(?:if|endif)/.test(each) ? '' : each)), language);
            const code = lines.slice(from, i + 1).join('\n');
            const kind = ITEM_KINDS.find((each) => inner.some((item) => item.kind === each));
            push({ kind: kind ?? 'directive', names: inner.flatMap(({ names }) => names), declared: inner.flatMap(({ declared }) => declared) }, code, i + 1);
            continue;
        }
        if (directive) {
            while (/\\\s*$/.test(lines[i] ?? '') && i + 1 < lines.length) i++;
            // A pragma such as "#pragma unroll" belongs to the loop below it.
            if (directive !== 'pragma') push({ kind: directive === 'include' ? 'top' : 'directive', names: [name], declared: directive === 'define' ? [name] : [] }, lines.slice(from, i + 1).join('\n'), i + 1);
            continue;
        }
        start ??= i;
        depth = countOpenBrackets(line, depth);
        if (depth > 0) continue;
        const readCode = () => lines.slice(start, i + 1).join('\n');
        if (/\}\s*$/.test(line)) {
            let below = i + 1;
            while (lines[below]?.trim() === '') below++;
            const next = lines[below]?.trimStart() ?? '';
            // "} catch", "};" and an initializer list go on after the brace, and so does a constructor that sets its members with braces.
            if (/^(?:catch\b|[;,.)])/.test(next) || (next.startsWith('{') && /^[^{};]*\)[^{};]*:[^:]/.test(readCode()))) continue;
        } else if (!/;\s*$/.test(line) && !(start === i && /^\s*(?:public|private|protected|default|case\b[^:]*)\s*:\s*$/.test(line))) continue;
        const code = readCode();
        push(classifyCode(code, language), code, i + 1);
    }
    const last = items.at(-1);
    if (start !== undefined) {
        const code = lines.slice(start).join('\n');
        push(classifyCode(code, language), code, lines.length);
    } else if (last) last.to = lines.length;
    return items;
}
