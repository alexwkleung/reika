// Several names in one match: an `export { … }` list, a CommonJS object, a grouped Go `const ( … )`.
export type NameListPattern = {
  re: RegExp;
  // `isImported` says whether the file only imported a local name. Exporting one again is a
  // re-export, and the ranking credit belongs to the file that defines it.
  names: (match: RegExpExecArray, isImported: (name: string) => boolean) => string[];
};

export type Language = {
  exts: string[];
  // `gm` so ^ anchors per line. A plain regex's first capture group is the definition name.
  patterns: Array<RegExp | NameListPattern>;
  // Language-level "is this part of the file's surface" rule (Python's _private, Go's
  // lowercase). TS/JS get the same effect from matching only `export` lines.
  keep?: (name: string) => boolean;
  // A single-file component (`.vue`, `.svelte`, `.astro`): the file's own name is the component
  // other files mention, since nothing inside the file names it.
  component?: boolean;
  // The part of a file that is code, for a kind that is mostly not code (markup around a
  // `<script>` block). The patterns run on what this returns; without it they see the whole file.
  code?: (text: string) => string;
};

const JS_COMMENT = /\/\*[\s\S]*?\*\/|\/\/.*/g;

// `a, type b, c as d` or the `c: d` of a destructured require.
function readJsNameList(list: string): Array<{ from: string; to: string }> {
  const entries: Array<{ from: string; to: string }> = [];
  for (const part of list.replace(JS_COMMENT, '').split(',')) {
    const m = /^\s*(?:type\s+)?(\w+)(?:(?:\s+as\s+|\s*:\s*)(\w+))?\s*$/.exec(part);
    if (m) entries.push({ from: m[1], to: m[2] ?? m[1] });
  }
  return entries;
}

function importedJsNames(text: string): Set<string> {
  // The whole clause up to `from` is spelled out: in a file with no semicolons, anything looser
  // runs on from the import into the next `{` and takes the file's own names for imported ones.
  const importClause =
    /^import\s+(?:type\s+)?(?:(\w+)\s*,?\s*)?(?:\{([^{}]*)\}|\*\s*as\s+(\w+))?\s*from\b/gm;
  const requireCall =
    /^[ \t]*(?:(?:const|let|var|import)\s+)?(?:(\w+)|\{([^{}]*)\})\s*=\s*require\s*\(/gm;
  // A doc comment's usage example imports the very name the file defines.
  const code = text.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, '');
  const names = new Set<string>();
  for (const clause of [importClause, requireCall]) {
    for (const [, binding, list, namespace] of code.matchAll(clause)) {
      if (binding) names.add(binding);
      if (namespace) names.add(namespace);
      for (const entry of readJsNameList(list ?? '')) names.add(entry.to);
    }
  }
  return names;
}

// Other files mention the exported name, so `b as c` gives `c`, but `d as default` gives `d`.
const exportListNames: NameListPattern['names'] = (match, isImported) =>
  readJsNameList(match[1])
    .filter(entry => !isImported(entry.from))
    .map(entry => (entry.to === 'default' ? entry.from : entry.to));

const singleNameUnlessImported: NameListPattern['names'] = (match, isImported) =>
  isImported(match[1]) ? [] : [match[1]];

// The two wrapped-export branches put the same name in different groups: a named `function App()`
// inside the wrapper call, or a binding in its argument list.
const wrappedDefaultName: NameListPattern['names'] = (match, isImported) => {
  const name = match[1] ?? match[2];
  return name && !isImported(name) ? [name] : [];
};

// What can hold a bracket or comma that is not structure (comments, strings, templates, regex
// literals), then the structure itself.
const JS_OBJECT_TOKEN =
  /\/\*[\s\S]*?\*\/|\/\/.*|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\[\s\S]|[^`\\])*`|\/(?<=[(,=:[!&|?]\s*\/)(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/|[{}()[\],]/g;

// The object's own keys. Splitting on every comma would read a method's parameters and a nested
// object's keys as exports, so only text directly inside the outer braces is looked at.
const commonJsObjectKeys: NameListPattern['names'] = (match, isImported) => {
  const text = match.input;
  const names: string[] = [];
  let depth = 1;
  let entry = '';
  let from = match.index + match[0].length;
  const readEntry = () => {
    const m = /^\s*(?:(?:async|get|set)\s+)?\*?\s*([A-Za-z_]\w*)\s*(?:$|\(|:([\s\S]*))/.exec(entry);
    const value = entry.trim() === m?.[1] ? m[1] : m?.[2]?.trim();
    entry = '';
    if (!m) return;
    const isReExport = value != null && (/^require\s*\(/.test(value) || isImported(value));
    if (!isReExport) names.push(m[1]);
  };
  JS_OBJECT_TOKEN.lastIndex = from;
  let token: RegExpExecArray | null;
  while (depth > 0 && (token = JS_OBJECT_TOKEN.exec(text)) !== null) {
    if (depth === 1) entry += text.slice(from, token.index);
    from = token.index + token[0].length;
    if (token[0] === ',') {
      if (depth === 1) readEntry();
    } else if (token[0].length === 1 && '{(['.includes(token[0])) {
      if (depth === 1) entry += token[0];
      depth++;
    } else if (token[0].length === 1) {
      depth--;
    } else if (depth === 1 && !token[0].startsWith('//') && !token[0].startsWith('/*')) {
      entry += '""';
    }
  }
  readEntry();
  return names;
};

// gofmt indents a group's own names by exactly one tab; a deeper line is inside a value. The name
// must end at a space, `=` or the line's end, since an iota member stands alone on its line.
const goGroupNames: NameListPattern['names'] = match =>
  match[1].split(/\r?\n/).flatMap(line => {
    const m = /^\t(\w+(?:[ \t]*,[ \t]*\w+)*)(?=[ \t=]|$)/.exec(line);
    return m ? m[1].split(',').map(name => name.trim()) : [];
  });

// `<script setup lang="ts">` in Vue, `<script context="module">` in Svelte: the tag's attributes
// vary, its body is TS/JS. Joined with a newline so two blocks cannot run into one line. The body is
// dedented because the patterns want `export` at column 0 and Prettier indents a Svelte script.
function scriptBlocks(text: string): string {
  return Array.from(text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g), m => dedent(m[1])).join(
    '\n',
  );
}

function dedent(code: string): string {
  const indent = /^([ \t]*)\S/m.exec(code)?.[1];
  return indent ? `\n${code}`.replaceAll(`\n${indent}`, '\n') : code;
}

// Astro's frontmatter: a `---` fence at the very top of the file, holding TS/JS.
function astroCode(text: string): string {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
  return `${frontmatter}\n${scriptBlocks(text)}`;
}

// `UserCard.vue` gives `UserCard`. A name another file could mention has to be an identifier, so
// `+page.svelte` and `[id].vue` give nothing — the path in the map line is all there is to say.
// `index.vue` gives `index`, which at least keeps the file in the map.
function componentName(fileName: string): string | null {
  const stem = fileName.slice(Math.max(fileName.lastIndexOf('/'), fileName.lastIndexOf('\\')) + 1);
  const name = stem.replace(/\.[^.]+$/, '');
  return /^[A-Za-z_]\w*$/.test(name) ? name : null;
}

// The last part of `public.users`, `"public"."User"`, `` `db`.`orders` `` or `[dbo].[Users]`, unquoted.
const sqlObjectName: NameListPattern['names'] = match => {
  const last = /(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|([\w$]+))$/.exec(match[1]);
  const name = last?.[1] ?? last?.[2] ?? last?.[3] ?? last?.[4];
  return name ? [name] : [];
};

// Shared by TS/JS and by the component formats whose code is written in them.
const JS_TS_PATTERNS: Language['patterns'] = [
  /^export\s+default\s+(?:async\s+)?function\b\s*\*?\s*(\w+)/gm,
  /^export\s+default\s+class\s+(\w+)/gm,
  // `export default App`, where App is defined above.
  {
    re: /^export\s+default\s+(?!(?:function|class|async|null|undefined|true|false)\b)([A-Za-z_]\w*)\s*;?\s*$/gm,
    names: singleNameUnlessImported,
  },
  // `export default memo(App)`, `React.forwardRef(App)`, `connect(mapState)(App)`: the wrapper is
  // the file's own call, so its argument is the name the file exports. A short list of wrappers,
  // since in `export default defineConfig(options)` the argument is not what the file exports.
  // The wrappers repeat, so `memo(forwardRef(App))` reads the same as one of them. A named
  // `function App() {}` names it too; an anonymous argument names nothing.
  {
    re: /^export\s+default\s+(?:(?:React\s*\.\s*)?(?:memo|forwardRef|observer)\s*(?:<[^<>\n]*>\s*)?\(\s*|connect\s*(?:<[^<>\n]*>\s*)?\([^()\n]*\)\s*\(\s*)+(?:function\b\s*\*?\s*(\w+)\s*\(|(?!function\b|async\b|class\b)(\w+)\s*[,)])/gm,
    names: wrappedDefaultName,
  },
  /^export\s+(?:declare\s+)?(?:async\s+)?function\b\s*\*?\s*(\w+)/gm,
  /^export\s+(?:declare\s+)?(?:const|let|var)\s+(?!enum\b)(\w+)/gm,
  /^export\s+(?:declare\s+)?(?:abstract\s+)?class\s+(\w+)/gm,
  /^export\s+(?:declare\s+)?type\s+(\w+)/gm,
  /^export\s+(?:declare\s+)?interface\s+(\w+)/gm,
  /^export\s+(?:declare\s+)?(?:const\s+)?enum\s+(\w+)/gm,
  /^export\s+(?:declare\s+)?namespace\s+(\w+)/gm,
  // `export { x } from './x'` is a re-export and names nothing here.
  { re: /^export\s+(?:type\s+)?\{([^{}]*)\}(?!\s*from\b)/gm, names: exportListNames },
  {
    re: /^(?:exports\s*=\s*)?module\.exports\s*=\s*(?:exports\s*=\s*)?\{/gm,
    names: commonJsObjectKeys,
  },
  {
    re: /^(?:exports\s*=\s*)?module\.exports\s*=\s*(?:exports\s*=\s*)?(?!(?:exports|null|undefined|true|false)\b)([A-Za-z_]\w*)\s*;?\s*$/gm,
    names: singleNameUnlessImported,
  },
  /^(?:module\.)?exports\.(\w+)\s*=(?!\s*require\b)/gm,
];

// Line-anchored definition shapes only. Regex can't see nesting, so the rule per language is:
// capture what a reader skimming the file would call its API — top-level definitions, plus
// members only where the language marks them (`pub fn`, `public …(`, `fun`, `func`).
// Everything else (locals, calls, control flow) stays out by construction: a call site is
// indented and has no type/keyword before the name.
export const LANGUAGES: Language[] = [
  {
    exts: ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs'],
    patterns: JS_TS_PATTERNS,
  },
  {
    // Props (`export let x`) count: they are the component's interface, and a file that passes one
    // mentions the name. A template's kebab-case `<user-card>` does not, and is left out.
    exts: ['.vue', '.svelte'],
    patterns: JS_TS_PATTERNS,
    component: true,
    code: scriptBlocks,
  },
  {
    // Astro's TS is in a `---` frontmatter fence as well as in `<script>` blocks.
    exts: ['.astro'],
    patterns: JS_TS_PATTERNS,
    component: true,
    code: astroCode,
  },
  {
    exts: ['.dart'],
    patterns: [
      /^[ \t]*(?:(?:abstract|base|interface|final|sealed|mixin)\s+)*(?:class|mixin|enum|extension(?:\s+type(?:\s+const)?)?)\s+(?!on\b)(\w+)/gm,
      /^typedef\s+[\w<>?,.\t ]*?(\w+)\s*(?:<[^=\n]*>\s*)?(?:=|;|\()/gm,
      // Column 0 with a return type before the name, and a `(` after it: a top-level function. A
      // call has no type in front of it and a `const`/`final`/`var` declaration has no `(`, unless
      // its type is a `void Function(int)`.
      /^(?!(?:if|for|while|switch|return|throw|await|assert|else|case|default|do|try|catch|yield|new)\b)[A-Za-z_][\w<>?,.\t ]*[ \t](?!Function\b)(\w+)[ \t]*(?:<[^()\n]*>[ \t]*)?\(/gm,
      /^(?:external\s+)?[A-Za-z_][\w<>?,.\t ]*[ \t]get\s+(\w+)/gm,
      /^(?:const|final|var|late\s+final)\s+(?:[\w<>?,\t[\]]+[ \t]+)?(\w+)\s*=/gm,
    ],
    keep: name => !name.startsWith('_'),
  },
  {
    exts: ['.scala', '.sc'],
    patterns: [
      // `private` is left out of the modifier lists, the way Python's `_` and Go's lowercase are.
      // `def this` is a constructor.
      /^[ \t]*(?:(?:protected(?:\[[^\]]*\])?|override|final|sealed|abstract|case|implicit|lazy|inline|open|opaque|transparent)\s+)*(?:class|trait|object|enum)\s+(\w+)/gm,
      /^[ \t]*(?:(?:protected(?:\[[^\]]*\])?|override|final|abstract|implicit|lazy|inline|transparent)\s+)*def\s+(?!this\b)(\w+)/gm,
      /^[ \t]*(?:(?:protected(?:\[[^\]]*\])?|override|implicit|lazy)\s+)*type\s+(\w+)/gm,
    ],
    keep: name => !name.startsWith('_'),
  },
  {
    exts: ['.ex', '.exs'],
    patterns: [
      // `defmodule MyApp.User` names User: that is what the files that alias or call it mention.
      /^[ \t]*def(?:module|protocol)\s+(?:[A-Z]\w*\.)*([A-Z]\w*)/gm,
      // `defp` is private to the module and stays out; `def unquote(name)` has no name to read.
      /^[ \t]*def(?:macro|delegate|guard)?\s+(?!unquote\b)(\w+)/gm,
    ],
    keep: name => !name.startsWith('_'),
  },
  {
    exts: ['.zig'],
    patterns: [
      // `pub` is Zig's export marker; a bare `fn` or `const` is private to the file.
      /^[ \t]*pub\s+(?:(?:inline|extern(?:\s+"[^"\n]*")?|export|noinline|threadlocal)\s+)*(?:fn|const|var)\s+(\w+)/gm,
    ],
  },
  {
    exts: ['.scad'],
    // OpenSCAD marks nothing public, so `module` and `function` are the surface; a top-level
    // `size = 10;` is a variable assignment, not a definition.
    patterns: [/^[ \t]*module\s+(\w+)\s*\(/gm, /^[ \t]*function\s+(\w+)\s*\(/gm],
  },
  {
    exts: ['.py', '.pyi'],
    patterns: [/^(?:async\s+)?def\s+(\w+)/gm, /^class\s+(\w+)/gm],
    keep: name => !name.startsWith('_'),
  },
  {
    exts: ['.go'],
    patterns: [
      /^func\s+(?:\([^)]*\)\s*)?(\w+)/gm,
      /^type\s+(\w+)/gm,
      /^\t(\w+)\s+(?:struct|interface)\s*\{/gm,
      /^(?:var|const)\s+(\w+)/gm,
      // The group closes at a column-0 `)`; an indented one ends a call inside it.
      { re: /^(?:var|const)\s*\([^\n)]*\n([\s\S]*?)^\)/gm, names: goGroupNames },
    ],
    keep: name => /^[A-Z]/.test(name),
  },
  {
    exts: ['.rs'],
    patterns: [
      // `mut` only follows `static` in Rust, and is a keyword wherever it lands, so a leading
      // `static mut G` cannot lose a real name to it.
      /^(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|unsafe|const|extern\s+"C")\s+)*(?:fn|struct|enum|trait|type|const|static|union)\s+(?:mut\s+)?(\w+)/gm,
      /^\s+pub(?:\([^)]*\))?\s+(?:(?:async|unsafe|const)\s+)*fn\s+(\w+)/gm,
      /^macro_rules!\s+(\w+)/gm,
    ],
  },
  {
    exts: ['.java', '.cs'],
    patterns: [
      /^\s*(?:(?:public|private|protected|internal|abstract|final|static|sealed|non-sealed|partial|readonly|strictfp)\s+)*(?:class|interface|enum|record(?:\s+(?:struct|class))?|struct|@interface)\s+(\w+)/gm,
      /^\s+(?:public|protected)\s+(?:(?:static|final|abstract|synchronized|default|native|virtual|override|async|sealed)\s+)*(?:<[^>]+>\s+)?(?:[\w.<>[\],?\s]+?\s+)?(\w+)\s*\(/gm,
    ],
  },
  {
    exts: ['.kt', '.kts'],
    patterns: [
      /^\s*(?:(?:public|private|internal|protected|open|abstract|final|data|sealed|inner|enum|annotation|value|inline)\s+)*(?:class|interface|object)\s+(\w+)/gm,
      /^\s*(?:(?:public|private|internal|protected|open|override|suspend|inline|operator|infix|tailrec|external|actual|expect)\s+)*fun\s+(?:<[^>]*>\s+)?(?:[\w.<>?]+\.)?(\w+)\s*\(/gm,
      /^typealias\s+(\w+)/gm,
    ],
  },
  {
    exts: ['.swift'],
    patterns: [
      // `@available(iOS 13, *)` and `nonisolated`/`indirect` sit where a modifier does.
      /^[ \t]*(?:(?:public|private|internal|fileprivate|open|final|static|class|override|mutating|convenience|required|nonisolated|indirect|@\w+(?:\([^)]*\))?)\s+)*(?:func|class|struct|enum|protocol|extension|actor|typealias)\s+(\w+)/gm,
    ],
  },
  {
    exts: ['.c', '.h', '.cc', '.cpp', '.cxx', '.hh', '.hpp', '.hxx', '.m', '.mm'],
    patterns: [
      // Column 0 + a type before the name: a definition or prototype, never a call or macro use.
      // `(?!\s*[*(])` keeps `void (*cb)(int)` and `__attribute__((…))` from reading as names.
      /^[A-Za-z_][\w:<>*&\s,]*?[\s*&](?:\w+::)*(~?\w+)\s*\((?!\s*[*(])/gm,
      /^(?:typedef\s+)?(?:struct|class|enum(?:\s+class)?|union)\s+(\w+)\s*(?:\{|:|$)/gm,
      // Indented, for a type inside a `namespace n { … }`. Stricter than column 0, since here
      // `class T` may be a template parameter and `struct ns::Foo x;` a local.
      /^[ \t]+(?:typedef\s+)?(?:struct|class|enum(?:\s+class)?|union)\s+(\w+)\s*(?:\{|:(?!:))/gm,
      /^typedef\s+.*?\b(\w+);/gm,
      /^\}\s*(\w+);/gm,
      // Objective-C, which shares these extensions (a `.h` may be either language).
      // `@protocol P;` only declares a protocol defined elsewhere.
      /^[ \t]*@(?:interface|protocol|implementation)\s+(\w+)\b(?!\s*[;,])/gm,
      // Column 0: an indented `+ (int)offset` is a C expression carried onto a new line.
      /^[-+]\s*\([^)]*\)\s*(\w+)/gm,
    ],
    keep: name => !C_KEYWORDS.has(name),
  },
  {
    exts: ['.rb'],
    patterns: [/^\s*def\s+(?:self\.)?(\w+[?!=]?)/gm, /^\s*(?:class|module)\s+(\w+)/gm],
  },
  {
    exts: ['.php'],
    patterns: [
      /^\s*(?:(?:public|protected|private|static|abstract|final)\s+)*function\s+&?(\w+)/gm,
      /^\s*(?:(?:abstract|final|readonly)\s+)*(?:class|interface|trait|enum)\s+(\w+)/gm,
    ],
  },
  {
    exts: ['.lua'],
    patterns: [
      /^(?:local\s+)?function\s+(?:[\w.]+[.:])?(\w+)/gm,
      /^(?:local\s+)?(?:[\w.]+\.)?(\w+)\s*=\s*function\b/gm,
    ],
  },
  {
    exts: ['.sh', '.bash', '.zsh'],
    patterns: [/^(?:function\s+)?([\w-]+)\s*\(\)\s*\{?/gm, /^function\s+([\w-]+)/gm],
  },
  {
    // Table, view, function, procedure, type and schema names — snake_case identifiers the app's
    // queries mention. An index, trigger or sequence name is generated, not referenced, so it stays
    // out: `pg_dump` writes a sequence for most tables, and they would fill the line.
    // Upper/lower case is SQL's, hence `i`; `public.foo` names `foo`.
    exts: ['.sql'],
    patterns: [
      {
        re: /^[ \t]*create\s+(?:or\s+(?:replace|alter)\s+)?(?:(?:temporary|temp|global|local|unique|materialized|foreign|virtual|external|unlogged|recursive)\s+)*(?:table|view|function|procedure|type|domain|schema|enum)\s+(?:if\s+not\s+exists\s+)?(?!if\s+not\b)((?:"[^"\n]+"|`[^`\n]+`|\[[^\]\n]+\]|[A-Za-z_][\w$]*)(?:\.(?:"[^"\n]+"|`[^`\n]+`|\[[^\]\n]+\]|[A-Za-z_][\w$]*))*)/gim,
        names: sqlObjectName,
      },
    ],
  },
  {
    // Terraform names a block with a label in quotes; `resource "type" "name"` gives the name, the
    // type being a provider's, and `var.region` / `module.vpc` / `aws_s3_bucket.logs` in the other
    // files are what mentions it. A label may hold a `-`. `locals` is a block of assignments, not a
    // definition.
    exts: ['.tf'],
    patterns: [
      /^[ \t]*(?:resource|data)\s+"[^"]+"\s+"?([\w-]+)"?/gm,
      /^[ \t]*(?:variable|output|module)\s+"?([\w-]+)"?/gm,
    ],
  },
];

export const C_KEYWORDS = new Set([
  'if',
  'else',
  'for',
  'while',
  'switch',
  'return',
  'sizeof',
  'alignof',
  'decltype',
  'noexcept',
  'static_assert',
  'catch',
  'new',
  'delete',
  'defined',
]);

export const LANGUAGE_BY_EXT = new Map<string, Language>();
for (const lang of LANGUAGES) for (const ext of lang.exts) LANGUAGE_BY_EXT.set(ext, lang);

export function extractSymbols(text: string, ext: string, fileName = ''): string[] {
  const lang = LANGUAGE_BY_EXT.get(ext);
  if (!lang) return [];
  const seen = new Set<string>();
  // The component is looked for first: if a file has more names than the map shows, the one other
  // files mention is the one to keep.
  if (lang.component) {
    const own = componentName(fileName);
    if (own) seen.add(own);
  }
  collect(lang, lang.code ? lang.code(text) : text, seen);
  return Array.from(seen);
}

function collect(lang: Language, text: string, seen: Set<string>): void {
  let imported: Set<string> | undefined;
  const isImported = (name: string) => (imported ??= importedJsNames(text)).has(name);
  for (const pattern of lang.patterns) {
    const re = pattern instanceof RegExp ? pattern : pattern.re;
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      for (const name of pattern instanceof RegExp ? [m[1]] : pattern.names(m, isImported)) {
        if (name && (!lang.keep || lang.keep(name))) seen.add(name);
      }
    }
  }
}
