import { createElement, type ReactNode } from 'react';
import type { AccentMark, MathNode } from '../../display/math.js';

// A formula as MathML, which every current browser typesets itself: no font, no library, and built
// as React elements like the rest of the page. By createElement because React's types have no
// MathML tags.
function el(tag: string, props: Record<string, unknown> | null, ...children: ReactNode[]) {
  return createElement(tag, props, ...children);
}

const MARKS: Record<AccentMark, string> = {
  hat: '^',
  bar: '‾',
  vec: '→',
  dot: '˙',
  ddot: '¨',
  tilde: '~',
  underline: '_',
};

const fence = (text: string) => (text ? el('mo', { fence: 'true', stretchy: 'true' }, text) : null);

function isLarge(node: MathNode): boolean {
  return node.kind === 'operator' && node.role === 'large';
}

// Limits go above and below in a display formula and beside it in a line of text, which the
// browser decides from `movablelimits`. An integral's stay beside it.
function takesLimits(node: MathNode): boolean {
  if (node.kind === 'function') return node.limits;
  return isLarge(node) && !/[∫∬∭∮]/.test((node as { text: string }).text);
}

function draw(node: MathNode): ReactNode {
  switch (node.kind) {
    case 'row':
      return el('mrow', null, ...node.children.map(draw));
    case 'ident':
      return el('mi', node.bold ? { className: 'md-math-bold' } : null, node.text);
    case 'number':
      return el('mn', null, node.text);
    case 'operator':
      return drawOperator(node.text, node.role);
    case 'function':
      return node.limits
        ? el('mo', { movablelimits: 'true', lspace: '0.17em', rspace: '0.17em' }, node.text)
        : el('mi', { mathvariant: 'normal' }, node.text);
    case 'text':
      // MathML trims a text run's outer spaces.
      return el('mtext', null, node.text.replace(/^ | $/g, '\u00a0'));
    case 'space':
      return el('mspace', { width: `${node.em}em` });
    case 'fraction':
      return el('mfrac', null, draw(node.top), draw(node.bottom));
    case 'binomial':
      return el(
        'mrow',
        null,
        fence('('),
        el('mfrac', { linethickness: '0' }, draw(node.top), draw(node.bottom)),
        fence(')'),
      );
    case 'root':
      return node.index
        ? el('mroot', null, draw(node.body), draw(node.index))
        : el('msqrt', null, draw(node.body));
    case 'scripts':
      return drawScripts(node.base, node.sub, node.sup);
    case 'accent': {
      const under = node.mark === 'underline';
      return el(
        under ? 'munder' : 'mover',
        under ? null : { accent: 'true' },
        draw(node.body),
        el(
          'mo',
          {
            className: under ? undefined : 'md-math-mark',
            stretchy: String(node.body.kind === 'row'),
          },
          MARKS[node.mark],
        ),
      );
    }
    case 'fenced':
      return el('mrow', null, fence(node.open), draw(node.body), fence(node.close));
    case 'boxed':
      return el('mrow', { className: 'md-math-boxed' }, draw(node.body));
    case 'grid': {
      const cases = node.open === '{' && !node.close;
      const table = el(
        'mtable',
        {
          className: node.aligned ? 'md-math-aligned' : cases ? 'md-math-cases' : undefined,
          displaystyle: node.aligned ? 'true' : undefined,
        },
        ...node.rows.map(cells =>
          el('mtr', null, ...cells.map(cell => el('mtd', null, draw(cell)))),
        ),
      );
      return node.open || node.close
        ? el('mrow', null, fence(node.open), table, fence(node.close))
        : table;
    }
  }
}

function drawOperator(text: string, role: string): ReactNode {
  // Written plainly, a bracket or bar keeps its size: only \left and \right stretch.
  if (role === 'open' || role === 'close' || /^[|‖]$/.test(text)) {
    return el('mo', { stretchy: 'false' }, text);
  }
  if (/^[a-z]/.test(text)) return el('mo', { lspace: '0.22em', rspace: '0.22em' }, text);
  // The operator dictionary spaces these as an infix, which a decimal point or `n!` is not.
  if (role === 'plain' && /^[./]$/.test(text)) return el('mo', { lspace: '0', rspace: '0' }, text);
  return el('mo', null, text);
}

function drawScripts(base: MathNode, sub: MathNode | null, sup: MathNode | null): ReactNode {
  const limits = takesLimits(base);
  const tag = limits
    ? sub && sup
      ? 'munderover'
      : sub
        ? 'munder'
        : 'mover'
    : sub && sup
      ? 'msubsup'
      : sub
        ? 'msub'
        : 'msup';
  return el(tag, null, draw(base), sub && draw(sub), sup && draw(sup));
}

export function MathFormula({ tree, display }: { tree: MathNode; display: boolean }) {
  return el('math', { display: display ? 'block' : 'inline' }, draw(tree));
}
