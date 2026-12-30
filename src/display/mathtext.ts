import type { AccentMark, MathNode } from './math.js';

// A formula as one line of Unicode, for the terminal: `∑ᵢ₌₁ⁿ xᵢ²`, `(a + b)/2`, `√(x + 1)`. A row
// of an aligned block gets a line of its own. Where Unicode has no script letter (there is no
// subscript b) the TeX spelling stays, `x_b`: a gap would read as a different formula.

const zip = (from: string, to: string) =>
  new Map([...from].map((ch, i) => [ch, [...to][i]!] as const));

const SUPERSCRIPTS = zip(
  '0123456789+−=()abcdefghijklmnoprstuvwxyzABDEGHIJKLMNOPRTUVW′∗°',
  '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ᵃᵇᶜᵈᵉᶠᵍʰⁱʲᵏˡᵐⁿᵒᵖʳˢᵗᵘᵛʷˣʸᶻᴬᴮᴰᴱᴳᴴᴵᴶᴷᴸᴹᴺᴼᴾᴿᵀᵁⱽᵂ′*°',
);
const SUBSCRIPTS = zip('0123456789+−=()aehijklmnoprstuvx', '₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₕᵢⱼₖₗₘₙₒₚᵣₛₜᵤᵥₓ');

const COMBINING: Record<AccentMark, string> = {
  hat: '\u0302',
  bar: '\u0304',
  vec: '\u20d7',
  dot: '\u0307',
  ddot: '\u0308',
  tilde: '\u0303',
  underline: '\u0332',
};

export function mathToText(node: MathNode): string {
  if (node.kind === 'grid' && node.aligned) {
    const lines = node.rows.map(cells => ({
      left: cells.length > 1 ? draw(cells[0]!, false).trim() : '',
      whole: sequence(cells.flatMap(flatten), false).trim(),
    }));
    // The first `&` lines the rows up: `= d` sits under the `=` above it.
    const column = Math.max(...lines.map(line => drawnLength(line.left)));
    return lines
      .filter(line => line.whole)
      .map(line => ' '.repeat(column > 0 ? indentOf(line.left, column) : 0) + line.whole)
      .join('\n');
  }
  return draw(node, false).trim();
}

function drawnLength(text: string): number {
  return [...text.replace(/\p{M}/gu, '')].length;
}

// An empty left side also lacks the space its relation would have had after it.
function indentOf(left: string, column: number): number {
  return column - drawnLength(left) + (left ? 0 : 1);
}

function flatten(node: MathNode): MathNode[] {
  return node.kind === 'row' ? node.children.flatMap(flatten) : [node];
}

// `tight` drops the spaces around operators, inside a script or a fraction's term.
function draw(node: MathNode, tight: boolean): string {
  switch (node.kind) {
    case 'row':
      return sequence(flatten(node), tight);
    case 'ident':
    case 'number':
    case 'operator':
    case 'function':
    case 'text':
      return node.text;
    case 'space':
      return node.em >= 1 ? '  ' : ' ';
    case 'fraction':
      return `${term(node.top, 'top')}/${term(node.bottom, 'bottom')}`;
    case 'binomial':
      return `C(${draw(node.top, tight)}, ${draw(node.bottom, tight)})`;
    case 'root':
      return drawRoot(node.index, term(node.body, 'bottom'));
    case 'scripts': {
      const base = isAtomic(node.base) ? draw(node.base, tight) : `(${draw(node.base, tight)})`;
      return base + script(node.sub, SUBSCRIPTS, '_') + script(node.sup, SUPERSCRIPTS, '^');
    }
    case 'accent':
      return accentedLetter(node, tight) ?? `${node.mark}(${draw(node.body, tight)})`;
    case 'fenced':
      return node.open + draw(node.body, tight) + node.close;
    case 'boxed':
      return draw(node.body, tight);
    case 'grid': {
      const rows = node.rows.map(cells => cells.map(cell => draw(cell, tight).trim()).join(', '));
      const body = rows.join('; ');
      return node.open || node.close ? node.open + body + node.close : `[${body}]`;
    }
  }
}

// `ȳ`, but null for x̄, which Unicode has only as a letter and a combining mark: some terminal fonts
// (Meslo's Nerd Font build) draw that mark in a column of its own, beside the letter.
function accentedLetter(node: MathNode & { kind: 'accent' }, tight: boolean): string | null {
  const letter = (draw(node.body, tight) + COMBINING[node.mark]).normalize('NFC');
  return [...letter].length === 1 ? letter : null;
}

function sequence(nodes: MathNode[], tight: boolean): string {
  let out = '';
  let previous: MathNode | null = null;
  for (const node of nodes) {
    const text = draw(node, tight);
    if (!text) continue;
    const gap = previous !== null && needsGap(previous, node, tight);
    // `∇_θ J`: a script Unicode could not raise or lower must not take the next letter with it.
    const runsOn = /[_^][^\s()]$/.test(out) && /^[\p{L}\p{N}]/u.test(text);
    if ((gap || runsOn) && !/\s$/.test(out) && !/^\s/.test(text)) out += ' ';
    out += node.kind === 'space' && /\s$/.test(out) ? '' : text;
    if (node.kind !== 'space') previous = isSign(node, previous) ? SIGN : node;
  }
  return out;
}

// `-x` and `(−1)`: a sign, not a subtraction.
const SIGN: MathNode = { kind: 'operator', text: '−', role: 'open' };

function isSign(node: MathNode, previous: MathNode | null): boolean {
  if (node.kind !== 'operator' || node.role !== 'binary' || !/^[+−±∓]$/.test(node.text))
    return false;
  if (previous === null) return true;
  return (
    previous.kind === 'operator' && ['relation', 'binary', 'open', 'comma'].includes(previous.role)
  );
}

function needsGap(left: MathNode, right: MathNode, tight: boolean): boolean {
  const l = roleOf(left);
  const r = roleOf(right);
  if (l === 'open' || r === 'close' || r === 'comma') return false;
  if (l === 'comma') return true;
  // Letters on both sides of a word, or it runs into them: `a mod n`, `log n`.
  if (l === 'word' || r === 'word') {
    return !(l === 'word' && r === 'open') && !(l === 'open' || r === 'plain');
  }
  if (l === 'large') return true;
  if (r === 'large') return !tight && l !== 'plain';
  if ([l, r].some(role => role === 'relation' || role === 'binary')) return !tight;
  // `1/2 x`, or the x joins the denominator.
  const isWide = (node: MathNode) => ['fraction', 'root', 'binomial'].includes(node.kind);
  return isWide(left) ? r !== 'plain' : isWide(right) && l !== 'plain';
}

function roleOf(node: MathNode): string {
  if (node.kind === 'scripts') return roleOf(node.base);
  if (node.kind === 'operator') return /^[a-z]/.test(node.text) ? 'word' : node.role;
  if (node.kind === 'function') return 'word';
  if (node.kind === 'accent') return accentedLetter(node, true) ? 'group' : 'word';
  if (node.kind === 'fenced') return node.open ? 'open-group' : 'group';
  // `\text{if }` carries its own spaces; `needsGap` never doubles one.
  if (node.kind === 'text') return 'text';
  return 'group';
}

function drawRoot(index: MathNode | null, body: string): string {
  if (!index) return `√${body}`;
  const degree = draw(index, true);
  if (degree === '2') return `√${body}`;
  if (degree === '3') return `∛${body}`;
  if (degree === '4') return `∜${body}`;
  const raised = inScript(degree, SUPERSCRIPTS);
  return raised === null ? `root(${degree}, ${body})` : `${raised}√${body}`;
}

function inScript(text: string, table: Map<string, string>): string | null {
  const drawn = [...text].map(ch => table.get(ch));
  return drawn.includes(undefined) ? null : drawn.join('');
}

function script(node: MathNode | null, table: Map<string, string>, marker: string): string {
  if (!node) return '';
  const text = draw(node, true).trim();
  if (!text) return '';
  // `90^\circ` is degrees.
  if (marker === '^' && text === '∘') return '°';
  const drawn = inScript(text, table);
  if (drawn !== null) return drawn;
  return [...text].length === 1 ? marker + text : `${marker}(${text})`;
}

// A fraction's or root's operand, in parentheses unless it is plainly one thing. A product may
// stand on top (`2a/b`) but not below (`1/(2a)`), apart from a differential (`dy/dx`).
function term(node: MathNode, side: 'top' | 'bottom'): string {
  const text = draw(node, false).trim();
  if (isAtomic(node)) return text;
  // `|S|`, and on top a call: below, `x/a(b)` would read as a product.
  if (/^\|[^|]+\|$/.test(text)) return text;
  if (side === 'top' && /^[\p{L}\p{M}]+\([^()]*\)$/u.test(text)) return text;
  const parts = flatten(node);
  const isProduct = parts.every(
    p => p.kind === 'ident' || p.kind === 'number' || (p.kind === 'scripts' && isAtomic(p.base)),
  );
  const isDifferential = isProduct && parts.length === 2 && /^[d∂]/.test(text);
  return (isProduct && side === 'top') || isDifferential ? text : `(${text})`;
}

function isAtomic(node: MathNode): boolean {
  if (node.kind === 'row') return node.children.length === 0;
  if (node.kind === 'scripts') return isAtomic(node.base);
  if (node.kind === 'boxed') return isAtomic(node.body);
  return node.kind !== 'fraction' && node.kind !== 'space';
}
