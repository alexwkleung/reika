// Most patterns are a regex whose first capture group is one definition name. A pattern that
// holds several names in one match says how to read them out.
export type NameListPattern = {
  re: RegExp;
  // Every name the match's first capture group holds, in source order. `text` is the file, for a
  // rule that needs more than the line (TS re-exports an imported binding).
  names: (group: string, text: string) => string[];
};

export type Language = {
  exts: string[];
  // Each pattern's first capture group is the definition name; `gm` so ^ anchors per line. A
  // `NameListPattern` instead captures a whole list of names in one match (an `export { … }`
  // body, a CommonJS object, a grouped Go `const ( … )`).
  patterns: Array<RegExp | NameListPattern>;
  // Language-level "is this part of the file's surface" rule (Python's _private, Go's
  // lowercase). TS/JS get the same effect from matching only `export` lines.
  keep?: (name: string) => boolean;
};

// `import { a, b as c } from './x'`: the names the file binds, as they are written locally.
let importsOfText = '';
let importsOfTextCache = new Set<string>();
function importsOf(text: string): Set<string> {
  if (text === importsOfText) return importsOfTextCache;
  const names = new Set<string>();
  for (const m of text.matchAll(/^import\s+[^;]*?\{([^}]*)\}/gm)) {
    for (const part of m[1].split(',')) {
      const n = /^\s*(?:type\s+)?(\w+)(?:\s+as\s+(\w+))?\s*$/.exec(part);
      if (n) names.add(n[2] ?? n[1]);
    }
  }
  for (const m of text.matchAll(/^import\s+(?:type\s+)?(\w+)\s*(?:,|\sfrom\b)/gm)) names.add(m[1]);
  importsOfText = text;
  importsOfTextCache = names;
  return names;
}

// `export { a, b as c, d as default }`. Other files mention the exported name, so `b as c` gives
// `c` while `d as default` — or `default as d` — gives the name the file gets from it. A name the
// file imported and exports again — `import { x } from './x'; export { x };` — is a re-export, not
// a definition, and is left out for the same reason `export { x } from './x'` is: the credit
// belongs to the file that defines `x`.
function exportListNames(group: string, text: string): string[] {
  const imported = importsOf(text);
  const names: string[] = [];
  for (const part of group.split(',')) {
    const m = /^\s*(?:type\s+)?(\w+)(?:\s+as\s+(\w+))?\s*$/.exec(part);
    if (!m) continue;
    const name = m[2] === 'default' ? m[1] : (m[2] ?? m[1]);
    if (!imported.has(m[1])) names.push(name);
  }
  return names;
}

// `module.exports = { a, b: c }`: the key is what a file requiring the module writes. Spreads and
// computed keys name nothing.
function commonJSObjectNames(group: string): string[] {
  const names: string[] = [];
  for (const part of group.split(',')) {
    const m = /^\s*(?:(?:async|get|set|static)\s+)?\*?\s*(\w+)/.exec(part);
    if (m) names.push(m[1]);
  }
  return names;
}

// A grouped Go block, `const (\n\tFoo = 1\n\tBar int = 2\n)`: one or more names per line, before
// the `=` or the type.
function goGroupNames(group: string): string[] {
  const names: string[] = [];
  for (const line of group.split('\n')) {
    const m = /^[ \t]*(\w+(?:[ \t]*,[ \t]*\w+)*)[ \t]*(?:=|[\w[\]*.]+\b)/.exec(line);
    if (m) for (const name of m[1].split(',')) names.push(name.trim());
  }
  return names;
}

// Line-anchored definition shapes only. Regex can't see nesting, so the rule per language is:
// capture what a reader skimming the file would call its API — top-level definitions, plus
// members only where the language marks them (`pub fn`, `public …(`, `fun`, `func`).
// Everything else (locals, calls, control flow) stays out by construction: a call site is
// indented and has no type/keyword before the name.
export const LANGUAGES: Language[] = [
  {
    exts: ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs'],
    patterns: [
      /^export\s+default\s+(?:async\s+)?function\s*\*?\s*(\w+)/gm,
      /^export\s+default\s+class\s+(\w+)/gm,
      // `export default App`, where App is defined above: the file's surface names App. One the
      // file only imported is a re-export, like `export { App }` after `import { App }`.
      {
        re: /^export\s+default\s+(?!function\b|class\b|async\b)(\w+)\s*;?\s*$/gm,
        names: (group, text) => (importsOf(text).has(group) ? [] : [group]),
      },
      /^export\s+(?:declare\s+)?(?:async\s+)?function\s*\*?\s*(\w+)/gm,
      /^export\s+(?:declare\s+)?(?:const|let|var)\s+(?!enum\b)(\w+)/gm,
      /^export\s+(?:declare\s+)?(?:abstract\s+)?class\s+(\w+)/gm,
      /^export\s+(?:declare\s+)?type\s+(\w+)/gm,
      /^export\s+(?:declare\s+)?interface\s+(\w+)/gm,
      /^export\s+(?:declare\s+)?(?:const\s+)?enum\s+(\w+)/gm,
      /^export\s+(?:declare\s+)?namespace\s+(\w+)/gm,
      // `export { a, b as c }`; `export { x } from './x'` is a re-export and names nothing here,
      // or a barrel file would take the credit from the file that defines `x`.
      { re: /^export\s+(?:type\s+)?\{([^}]*)\}(?!\s*from\b)/gm, names: exportListNames },
      /^exports\.(\w+)\s*=/gm,
      { re: /^module\.exports\s*=\s*\{([^}]*)\}/gm, names: commonJSObjectNames },
      /^module\.exports\s*=\s*(\w+)\s*;?\s*$/gm,
      /^module\.exports\.(\w+)\s*=/gm,
    ],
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
      // A grouped declaration, `const (\n\tFoo = 1\n\tBar = 2\n)`.
      { re: /^(?:var|const)\s*\([ \t]*\n([\s\S]*?)\n[ \t]*\)/gm, names: goGroupNames },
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
      // Indented so a class inside a `namespace n { … }` is named. The trailing `{|:|$` keeps
      // `class Foo;` forward declarations out.
      /^[ \t]*(?:typedef\s+)?(?:struct|class|enum(?:\s+class)?|union)\s+(\w+)\s*(?:\{|:|$)/gm,
      /^typedef\s+.*?\b(\w+);/gm,
      /^\}\s*(\w+);/gm,
      // Objective-C, which shares these extensions (a `.h` may be either language).
      /^[ \t]*@(?:interface|protocol|implementation)\s+(\w+)/gm,
      /^[ \t]*[-+]\s*\([^)]*\)\s*(\w+)/gm,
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

export function extractSymbols(text: string, ext: string): string[] {
  const lang = LANGUAGE_BY_EXT.get(ext);
  if (!lang) return [];
  const seen = new Set<string>();
  for (const pattern of lang.patterns) {
    const re = pattern instanceof RegExp ? pattern : pattern.re;
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const group = m[1];
      if (!group) continue;
      for (const name of pattern instanceof RegExp ? [group] : pattern.names(group, text)) {
        if (!lang.keep || lang.keep(name)) seen.add(name);
      }
    }
  }
  return Array.from(seen);
}
