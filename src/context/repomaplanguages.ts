export type Language = {
  exts: string[];
  // Each pattern's first capture group is the definition name; `gm` so ^ anchors per line.
  patterns: RegExp[];
  // Language-level "is this part of the file's surface" rule (Python's _private, Go's
  // lowercase). TS/JS get the same effect from matching only `export` lines.
  keep?: (name: string) => boolean;
};

// Line-anchored definition shapes only. Regex can't see nesting, so the rule per language is:
// capture what a reader skimming the file would call its API — top-level definitions, plus
// members only where the language marks them (`pub fn`, `public …(`, `fun`, `func`).
// Everything else (locals, calls, control flow) stays out by construction: a call site is
// indented and has no type/keyword before the name.
export const LANGUAGES: Language[] = [
  {
    exts: ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs'],
    patterns: [
      /^export\s+default\s+(?:async\s+)?function\s+(\w+)/gm,
      /^export\s+default\s+class\s+(\w+)/gm,
      /^export\s+(?:async\s+)?function\s+(\w+)/gm,
      /^export\s+(?:const|let|var)\s+(?!enum\b)(\w+)/gm,
      /^export\s+(?:abstract\s+)?class\s+(\w+)/gm,
      /^export\s+type\s+(\w+)/gm,
      /^export\s+interface\s+(\w+)/gm,
      /^export\s+(?:const\s+)?enum\s+(\w+)/gm,
      /^exports\.(\w+)\s*=/gm,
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
    ],
    keep: name => /^[A-Z]/.test(name),
  },
  {
    exts: ['.rs'],
    patterns: [
      /^(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|unsafe|const|extern\s+"C")\s+)*(?:fn|struct|enum|trait|type|const|static|union)\s+(\w+)/gm,
      /^\s+pub(?:\([^)]*\))?\s+(?:(?:async|unsafe|const)\s+)*fn\s+(\w+)/gm,
      /^macro_rules!\s+(\w+)/gm,
    ],
  },
  {
    exts: ['.java', '.cs'],
    patterns: [
      /^\s*(?:(?:public|private|protected|internal|abstract|final|static|sealed|non-sealed|partial|readonly|strictfp)\s+)*(?:class|interface|enum|record|struct|@interface)\s+(\w+)/gm,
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
      /^\s*(?:(?:public|private|internal|fileprivate|open|final|static|class|override|mutating|convenience|required|@\w+)\s+)*(?:func|class|struct|enum|protocol|extension|actor|typealias)\s+(\w+)/gm,
    ],
  },
  {
    exts: ['.c', '.h', '.cc', '.cpp', '.cxx', '.hh', '.hpp', '.hxx', '.m', '.mm'],
    patterns: [
      // Column 0 + a type before the name: a definition or prototype, never a call or macro use.
      // `(?!\s*[*(])` keeps `void (*cb)(int)` and `__attribute__((…))` from reading as names.
      /^[A-Za-z_][\w:<>*&\s,]*?[\s*&](?:\w+::)*(~?\w+)\s*\((?!\s*[*(])/gm,
      /^(?:typedef\s+)?(?:struct|class|enum(?:\s+class)?|union)\s+(\w+)\s*(?:\{|:|$)/gm,
      /^typedef\s+.*?\b(\w+);/gm,
      /^\}\s*(\w+);/gm,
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
  for (const re of lang.patterns) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const name = m[1];
      if (name && (!lang.keep || lang.keep(name))) seen.add(name);
    }
  }
  return Array.from(seen);
}
