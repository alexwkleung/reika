// The LaTeX subset a reply's math is drawn from, parsed to a small tree both front ends render: the
// TUI as one line of Unicode (mathtext.ts), the page as MathML. Anything outside the subset fails
// the whole formula, which is then shown as its source: half a formula reads as a different one.

export type MathNode =
  | { kind: 'row'; children: MathNode[] }
  | { kind: 'ident'; text: string; bold?: boolean }
  | { kind: 'number'; text: string }
  | { kind: 'operator'; text: string; role: OperatorRole }
  | { kind: 'function'; text: string; limits: boolean }
  | { kind: 'text'; text: string }
  | { kind: 'space'; em: number }
  | { kind: 'fraction'; top: MathNode; bottom: MathNode }
  | { kind: 'binomial'; top: MathNode; bottom: MathNode }
  | { kind: 'root'; body: MathNode; index: MathNode | null }
  | { kind: 'scripts'; base: MathNode; sub: MathNode | null; sup: MathNode | null }
  | { kind: 'accent'; mark: AccentMark; body: MathNode }
  | { kind: 'fenced'; open: string; close: string; body: MathNode }
  | { kind: 'boxed'; body: MathNode }
  // `aligned` rows are lines of one derivation; otherwise a matrix between its fences.
  | { kind: 'grid'; aligned: boolean; open: string; close: string; rows: MathNode[][] };

export type OperatorRole = 'relation' | 'binary' | 'large' | 'open' | 'close' | 'comma' | 'plain';
export type AccentMark = 'hat' | 'bar' | 'vec' | 'dot' | 'ddot' | 'tilde' | 'underline';

const words = (list: string) => list.trim().split(/\s+/);
const pairs = (list: string) =>
  words(list).map(entry => {
    const at = entry.indexOf(':');
    return [entry.slice(0, at), entry.slice(at + 1)] as const;
  });

const IDENTIFIERS = new Map<string, string>(
  pairs(`
    alpha:α beta:β gamma:γ delta:δ epsilon:ϵ varepsilon:ε zeta:ζ eta:η theta:θ vartheta:ϑ iota:ι
    kappa:κ lambda:λ mu:μ nu:ν xi:ξ pi:π varpi:ϖ rho:ρ varrho:ϱ sigma:σ varsigma:ς tau:τ
    upsilon:υ phi:ϕ varphi:φ chi:χ psi:ψ omega:ω Gamma:Γ Delta:Δ Theta:Θ Lambda:Λ Xi:Ξ Pi:Π
    Sigma:Σ Upsilon:Υ Phi:Φ Psi:Ψ Omega:Ω infty:∞ partial:∂ nabla:∇ ell:ℓ hbar:ℏ emptyset:∅
    varnothing:∅ aleph:ℵ Re:ℜ Im:ℑ top:⊤ bot:⊥ imath:ı jmath:ȷ
  `),
);

const OPERATORS = new Map<string, readonly [string, OperatorRole]>();
const addOperators = (role: OperatorRole, list: string) => {
  for (const [name, text] of pairs(list)) OPERATORS.set(name, [text, role]);
};
addOperators(
  'relation',
  `
    eq:= ne:≠ neq:≠ le:≤ leq:≤ leqslant:⩽ ge:≥ geq:≥ geqslant:⩾ lt:< gt:> ll:≪ gg:≫ approx:≈
    equiv:≡ sim:∼ simeq:≃ cong:≅ propto:∝ in:∈ notin:∉ ni:∋ subset:⊂ subseteq:⊆ supset:⊃
    supseteq:⊇ to:→ rightarrow:→ leftarrow:← gets:← leftrightarrow:↔ Rightarrow:⇒ Leftarrow:⇐
    Leftrightarrow:⇔ longrightarrow:⟶ longleftarrow:⟵ implies:⟹ impliedby:⟸ iff:⟺ mapsto:↦
    uparrow:↑ downarrow:↓ mid:∣ nmid:∤ parallel:∥ perp:⟂ vdash:⊢ models:⊨ prec:≺ succ:≻
    preceq:⪯ succeq:⪰ coloneqq:≔ triangleq:≜
  `,
);
addOperators(
  'binary',
  `
    pm:± mp:∓ times:× div:÷ cdot:⋅ ast:∗ star:⋆ circ:∘ bullet:• cup:∪ cap:∩ setminus:∖ wedge:∧
    land:∧ vee:∨ lor:∨ oplus:⊕ ominus:⊖ otimes:⊗ odot:⊙ bmod:mod
  `,
);
addOperators(
  'large',
  `
    sum:∑ prod:∏ coprod:∐ int:∫ iint:∬ iiint:∭ oint:∮ bigcup:⋃ bigcap:⋂ bigoplus:⨁ bigotimes:⨂
    bigvee:⋁ bigwedge:⋀
  `,
);
addOperators(
  'plain',
  `
    forall:∀ exists:∃ nexists:∄ neg:¬ lnot:¬ ldots:… dots:… dotsc:… dotsb:⋯ cdots:⋯ vdots:⋮ ddots:⋱
    prime:′ angle:∠ therefore:∴ because:∵ degree:° backslash:\\ %:% $:$ #:# &:& _:_
  `,
);
addOperators('open', '{:{ lbrace:{ lbrack:[ langle:⟨ lfloor:⌊ lceil:⌈ lvert:| lVert:‖');
addOperators('close', '}:} rbrace:} rbrack:] rangle:⟩ rfloor:⌋ rceil:⌉ rvert:| rVert:‖');
OPERATORS.set('|', ['‖', 'plain']);
OPERATORS.set('Vert', ['‖', 'plain']);
OPERATORS.set('vert', ['|', 'plain']);
OPERATORS.set('colon', [':', 'plain']);

const CHARACTERS = new Map<string, readonly [string, OperatorRole]>([
  ['=', ['=', 'relation']],
  ['<', ['<', 'relation']],
  ['>', ['>', 'relation']],
  [':', [':', 'relation']],
  ['+', ['+', 'binary']],
  ['-', ['−', 'binary']],
  ['*', ['∗', 'binary']],
  ['(', ['(', 'open']],
  ['[', ['[', 'open']],
  [')', [')', 'close']],
  [']', [']', 'close']],
  [',', [',', 'comma']],
  [';', [';', 'comma']],
  ['|', ['|', 'plain']],
  ['/', ['/', 'plain']],
  ['!', ['!', 'plain']],
  ['?', ['?', 'plain']],
  ['.', ['.', 'plain']],
]);

const FUNCTIONS = new Set(
  words(`
    sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh log ln lg exp deg dim ker hom arg
  `),
);
const LIMIT_FUNCTIONS = new Set(
  words('lim max min sup inf limsup liminf argmax argmin det gcd Pr'),
);

const SPACES = new Map<string, number>([
  [',', 0.17],
  [':', 0.22],
  [';', 0.28],
  [' ', 0.28],
  ['!', 0],
  ['quad', 1],
  ['qquad', 2],
]);

const ACCENTS = new Map<string, AccentMark>([
  ['hat', 'hat'],
  ['widehat', 'hat'],
  ['bar', 'bar'],
  ['overline', 'bar'],
  ['vec', 'vec'],
  ['overrightarrow', 'vec'],
  ['dot', 'dot'],
  ['ddot', 'ddot'],
  ['tilde', 'tilde'],
  ['widetilde', 'tilde'],
  ['underline', 'underline'],
]);

const IGNORED = new Set(
  words(`
    displaystyle textstyle scriptstyle limits nolimits nonumber notag big Big bigg Bigg bigl bigr
    Bigl Bigr biggl biggr Biggl Biggr middle
  `),
);
const TEXT_COMMANDS = new Set(
  words('text textrm textit textbf texttt textsf mbox mathrm mathsf mathtt'),
);
const ALIGNED = new Set(
  words('aligned align align* gathered gather gather* split equation equation* alignat*'),
);
const MATRIX_FENCES = new Map<string, readonly [string, string]>([
  ['matrix', ['', '']],
  ['smallmatrix', ['', '']],
  ['array', ['', '']],
  ['pmatrix', ['(', ')']],
  ['bmatrix', ['[', ']']],
  ['Bmatrix', ['{', '}']],
  ['vmatrix', ['|', '|']],
  ['Vmatrix', ['‖', '‖']],
  ['cases', ['{', '']],
]);

const DOUBLE_STRUCK: Record<string, string> = {
  C: 'ℂ',
  H: 'ℍ',
  N: 'ℕ',
  P: 'ℙ',
  Q: 'ℚ',
  R: 'ℝ',
  Z: 'ℤ',
};
const SCRIPT: Record<string, string> = {
  B: 'ℬ',
  E: 'ℰ',
  F: 'ℱ',
  H: 'ℋ',
  I: 'ℐ',
  L: 'ℒ',
  M: 'ℳ',
  R: 'ℛ',
};

// Unicode's mathematical alphabets, with holes where the letter already existed elsewhere.
function capitalFrom(first: number, holes: Record<string, string>, ch: string): string {
  if (holes[ch]) return holes[ch];
  return /[A-Z]/.test(ch) ? String.fromCodePoint(first + ch.charCodeAt(0) - 65) : ch;
}

const MAX_SOURCE_CHARS = 4000;
const MAX_DEPTH = 40;

class Unsupported extends Error {}

export function parseMath(source: string): MathNode | null {
  if (source.length > MAX_SOURCE_CHARS) return null;
  try {
    const parser = new Parser(source);
    const rows = parser.rows(null);
    // A bare `\\` outside an environment still means a new line.
    return rows.length === 1 && rows[0]!.length === 1 ? rows[0]![0]! : alignedGrid(rows);
  } catch (err) {
    if (err instanceof Unsupported) return null;
    throw err;
  }
}

function alignedGrid(rows: MathNode[][]): MathNode {
  return { kind: 'grid', aligned: true, open: '', close: '', rows };
}

function row(children: MathNode[]): MathNode {
  return children.length === 1 ? children[0]! : { kind: 'row', children };
}

class Parser {
  private at = 0;
  private depth = 0;
  constructor(private readonly source: string) {}

  // Cells split at `&`, rows at `\\`, up to `\end{env}` or, with no env, the end of the source.
  rows(env: string | null): MathNode[][] {
    const rows: MathNode[][] = [[]];
    for (;;) {
      rows.at(-1)!.push(this.sequence());
      if (this.take('&')) continue;
      if (this.take('\\\\')) {
        this.match(/\*?(?:\s*\[[^\]]*\])?/y);
        rows.push([]);
        continue;
      }
      if (env !== null) {
        if (!this.take(`\\end{${env}}`)) throw new Unsupported();
      } else if (this.at < this.source.length) {
        throw new Unsupported();
      }
      break;
    }
    const isBlank = (cells: MathNode[]) =>
      cells.every(cell => cell.kind === 'row' && cell.children.length === 0);
    if (rows.length > 1 && isBlank(rows.at(-1)!)) rows.pop();
    return rows;
  }

  // Everything up to a closer that belongs to the caller, which checks it is the one it wants.
  private sequence(): MathNode {
    if (++this.depth > MAX_DEPTH) throw new Unsupported();
    const children: MathNode[] = [];
    for (;;) {
      this.skipSpace();
      if (this.at >= this.source.length || this.isAtCloser()) break;
      const base = /[\^_']/.test(this.source[this.at]!) ? row([]) : this.atom();
      if (base) children.push(this.withScripts(base));
    }
    this.depth--;
    return row(children);
  }

  private isAtCloser(): boolean {
    const rest = this.source.slice(this.at, this.at + 7);
    return /^(?:[}&]|\\\\|\\right(?![a-zA-Z])|\\end\{)/.test(rest);
  }

  private withScripts(base: MathNode): MathNode {
    let sub: MathNode | null = null;
    let sup: MathNode | null = null;
    let primes = '';
    for (;;) {
      this.skipSpace();
      this.match(/\\(?:no)?limits(?![a-zA-Z])\s*/y);
      if (this.take("'")) {
        primes += '′';
      } else if (this.take('_')) {
        if (sub) throw new Unsupported();
        sub = this.argument();
      } else if (this.take('^')) {
        if (sup) throw new Unsupported();
        sup = this.argument();
      } else {
        break;
      }
    }
    if (primes) {
      const mark: MathNode = { kind: 'operator', text: primes, role: 'plain' };
      sup = sup ? { kind: 'row', children: [mark, sup] } : mark;
    }
    return sub || sup ? { kind: 'scripts', base, sub, sup } : base;
  }

  // One argument: a braced group, or the single character or command TeX would take.
  private argument(): MathNode {
    this.skipSpace();
    if (this.at >= this.source.length || this.isAtCloser()) throw new Unsupported();
    if (++this.depth > MAX_DEPTH) throw new Unsupported();
    const digit = this.match(/\d/y);
    const node = digit ? ({ kind: 'number', text: digit } as const) : this.atom();
    this.depth--;
    if (!node) throw new Unsupported();
    return node;
  }

  // null for a command that draws nothing.
  private atom(): MathNode | null {
    if (this.take('{')) {
      const body = this.sequence();
      this.expect('}');
      return body;
    }
    const number = this.match(/\d+(?:\.\d+)?|\.\d+/y);
    if (number) return { kind: 'number', text: number };
    if (this.source[this.at] === '\\') return this.command();
    const ch = String.fromCodePoint(this.source.codePointAt(this.at)!);
    this.at += ch.length;
    if (ch === '~') return { kind: 'space', em: 0.28 };
    const operator = CHARACTERS.get(ch);
    if (operator) return { kind: 'operator', text: operator[0], role: operator[1] };
    // `$`, `%`, `#` and a backtick mean something else in TeX, or that this was never math.
    if (/[\p{L}\p{M}]/u.test(ch)) return { kind: 'ident', text: ch };
    if (/[^\p{ASCII}\p{C}]/u.test(ch)) return { kind: 'operator', text: ch, role: 'plain' };
    throw new Unsupported();
  }

  private command(): MathNode | null {
    const name = this.match(/\\(?:[a-zA-Z]+|[^a-zA-Z])/y)?.slice(1);
    if (!name) throw new Unsupported();
    const ident = IDENTIFIERS.get(name);
    if (ident) return { kind: 'ident', text: ident };
    const operator = OPERATORS.get(name);
    if (operator) return { kind: 'operator', text: operator[0], role: operator[1] };
    if (FUNCTIONS.has(name)) return { kind: 'function', text: name, limits: false };
    if (LIMIT_FUNCTIONS.has(name)) return { kind: 'function', text: name, limits: true };
    const space = SPACES.get(name);
    if (space !== undefined) return space > 0 ? { kind: 'space', em: space } : null;
    if (IGNORED.has(name)) return null;
    if (TEXT_COMMANDS.has(name)) return { kind: 'text', text: this.rawGroup() };
    const mark = ACCENTS.get(name);
    if (mark) return { kind: 'accent', mark, body: this.argument() };
    switch (name) {
      case 'frac':
      case 'dfrac':
      case 'tfrac':
        return { kind: 'fraction', top: this.argument(), bottom: this.argument() };
      case 'binom':
        return { kind: 'binomial', top: this.argument(), bottom: this.argument() };
      case 'sqrt': {
        const index = this.match(/\s*\[[^\]]*\]/y);
        const parsed = index ? parseMath(index.trim().slice(1, -1)) : null;
        if (index && !parsed) throw new Unsupported();
        return { kind: 'root', index: parsed, body: this.argument() };
      }
      case 'boxed':
        return { kind: 'boxed', body: this.argument() };
      case 'operatorname':
        this.take('*');
        return { kind: 'function', text: this.rawGroup(), limits: false };
      case 'pmod':
        return row([
          { kind: 'space', em: 0.5 },
          {
            kind: 'fenced',
            open: '(',
            close: ')',
            body: row([{ kind: 'function', text: 'mod', limits: false }, this.argument()]),
          },
        ]);
      case 'tag':
        return row([
          { kind: 'space', em: 2 },
          { kind: 'text', text: `(${this.rawGroup()})` },
        ]);
      case 'mathbb':
        return this.letters(ch => capitalFrom(0x1d538, DOUBLE_STRUCK, ch));
      case 'mathcal':
      case 'mathscr':
        return this.letters(ch => capitalFrom(0x1d49c, SCRIPT, ch));
      case 'mathbf':
      case 'boldsymbol':
      case 'bm':
        return embolden(this.argument());
      case 'mathit':
        return this.argument();
      case 'left':
        return this.leftRight();
      case 'begin':
        return this.environment();
      default:
        throw new Unsupported();
    }
  }

  private leftRight(): MathNode {
    const open = this.delimiter();
    const body = this.sequence();
    if (!this.match(/\\right(?![a-zA-Z])/y)) throw new Unsupported();
    return { kind: 'fenced', open, close: this.delimiter(), body };
  }

  private delimiter(): string {
    this.skipSpace();
    const written = this.match(/\\(?:[a-zA-Z]+|[{}|])|[()[\]|./<>]/y);
    if (!written) throw new Unsupported();
    if (written === '.') return '';
    if (written === '<') return '⟨';
    if (written === '>') return '⟩';
    if (written[0] !== '\\') return written;
    const operator = OPERATORS.get(written.slice(1));
    if (!operator) throw new Unsupported();
    return operator[0];
  }

  private environment(): MathNode {
    const env = this.match(/\{[a-zA-Z]+\*?\}/y)?.slice(1, -1);
    if (!env) throw new Unsupported();
    if (++this.depth > MAX_DEPTH) throw new Unsupported();
    const fences = MATRIX_FENCES.get(env);
    if (!fences && !ALIGNED.has(env)) throw new Unsupported();
    if (env === 'array' || env === 'alignat*') this.match(/\s*\{[^}]*\}/y);
    const rows = this.rows(env);
    this.depth--;
    if (!fences) return alignedGrid(rows);
    return { kind: 'grid', aligned: false, open: fences[0], close: fences[1], rows };
  }

  private letters(styled: (ch: string) => string): MathNode {
    this.skipSpace();
    const text = this.source[this.at] === '{' ? this.rawGroup() : this.match(/[a-zA-Z0-9]/y);
    if (!text || !/^[a-zA-Z0-9 ]+$/.test(text)) throw new Unsupported();
    return row(
      [...text.replaceAll(' ', '')].map(ch => ({ kind: 'ident', text: styled(ch) }) as const),
    );
  }

  // Text, not math: `\text{if } x` keeps its space. Nested braces or commands are not text we know.
  private rawGroup(): string {
    const group = this.match(/\s*\{(?:[^{}\\$]|\\[ _%$&#])*\}/y);
    if (!group) throw new Unsupported();
    return group.trimStart().slice(1, -1).replace(/\\(.)/g, '$1');
  }

  private skipSpace(): void {
    this.match(/\s+/y);
  }

  private take(text: string): boolean {
    if (!this.source.startsWith(text, this.at)) return false;
    this.at += text.length;
    return true;
  }

  private expect(text: string): void {
    if (!this.take(text)) throw new Unsupported();
  }

  private match(sticky: RegExp): string | null {
    sticky.lastIndex = this.at;
    const found = sticky.exec(this.source)?.[0] ?? null;
    if (found) this.at += found.length;
    return found;
  }
}

function embolden(node: MathNode): MathNode {
  if (node.kind === 'ident') return { ...node, bold: true };
  if (node.kind === 'row') return { ...node, children: node.children.map(embolden) };
  return node;
}
