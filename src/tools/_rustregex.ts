// JavaScript regex → the Rust syntax `rg` reads, meaning the same thing on every line, or null when
// no exact spelling is known and the JS engine should answer. An allowlist on purpose: many
// patterns compile in both dialects and match differently (`\A`, `[[a-z]]`, `[a&&b]`), and grep
// trusts rg's zero, so a wrong translation is a silent "not here".

// JS's \w \d \b are ASCII-only, Rust's are Unicode. Spelled out rather than run under
// --no-unicode, which would also make `.` match one byte of a multi-byte character.
const OUTSIDE_CLASS: Record<string, string> = {
  w: '[0-9A-Za-z_]',
  W: '[^0-9A-Za-z_]',
  d: '[0-9]',
  D: '[^0-9]',
  b: '(?-u:\\b)',
  B: '(?-u:\\B)',
};
const INSIDE_CLASS: Record<string, string> = {
  w: '0-9A-Za-z_',
  W: '[^0-9A-Za-z_]',
  d: '0-9',
  D: '[^0-9]',
};
const SAME_IN_BOTH = 'sSnrtfv';
const QUANTIFIER_RE = /^\{\d+(?:,\d*)?\}/;

export function toRustPattern(js: string): string | null {
  let out = '';
  let inClass = false;
  for (let i = 0; i < js.length; i++) {
    const c = js[i];
    const rest = js.slice(i);
    if (c === '\\') {
      const next = js[i + 1];
      if (next === undefined) return null;
      const shorthand = (inClass ? INSIDE_CLASS : OUTSIDE_CLASS)[next];
      const verbatim = /^\\(?:x[0-9A-Fa-f]{2}|u[0-9A-Fa-f]{4}|[pP]\{[^}]*\})/.exec(rest)?.[0];
      if (verbatim) {
        out += verbatim;
        i += verbatim.length - 1;
        continue;
      }
      if (shorthand || (inClass && 'sS'.includes(next))) {
        // JS reads `[a-\w]` and `[\w-a]` with a literal '-'; Rust would see a range.
        if (inClass && (js[i - 1] === '-' || (js[i + 2] === '-' && js[i + 3] !== ']'))) return null;
        out += shorthand ?? `\\${next}`;
      } else if (SAME_IN_BOTH.includes(next)) out += `\\${next}`;
      else if (/[A-Za-z0-9]/.test(next)) return null;
      // `\<` and `\>` are word anchors in Rust; an escaped space or non-ASCII character is refused.
      else out += /[<>\s]|[^\x00-\x7f]/.test(next) ? next : `\\${next}`;
      i++;
      continue;
    }
    if (inClass) {
      if (c === ']') inClass = false;
      if (rest.startsWith('--')) return null;
      // Nested classes and the set operators && and ~~ are Rust-only syntax.
      out += '[&~'.includes(c) ? `\\${c}` : c;
      continue;
    }
    if (c === '[') {
      // `[]` matches nothing and `[^]` anything in JS; Rust reads the `]` as a member.
      if (/^\[\^?\]/.test(rest)) return null;
      inClass = true;
      out += c;
      if (js[i + 1] === '^') {
        out += '^';
        i++;
      }
      continue;
    }
    if (c === '{') {
      const quantifier = QUANTIFIER_RE.exec(rest)?.[0];
      out += quantifier ?? '\\{';
      i += (quantifier?.length ?? 1) - 1;
      continue;
    }
    out += c === '}' || c === ']' ? `\\${c}` : c;
  }
  return inClass ? null : out;
}
