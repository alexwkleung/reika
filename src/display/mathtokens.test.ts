import type { Token, Tokens } from 'marked';
import { describe, expect, it } from 'vitest';
import { lexMarkdown, type MathToken } from './mathtokens.js';

function mathIn(text: string): string[] {
  const found: string[] = [];
  const visit = (tokens: Token[] = []) => {
    for (const token of tokens) {
      if (token.type === 'math') {
        const { raw, display } = token as MathToken;
        found.push(`${display ? 'display' : 'inline'} ${raw.trim()}`);
      }
      if (token.type === 'list') visit((token as Tokens.List).items);
      if ('tokens' in token) visit(token.tokens);
    }
  };
  visit(lexMarkdown(text));
  return found;
}

describe('lexMarkdown', () => {
  it('finds each delimiter, in prose, lists and bold', () => {
    expect(mathIn('Let \\(a_i * b_i\\) be')).toEqual(['inline \\(a_i * b_i\\)']);
    expect(mathIn('So:\n\\[\na = b\n\\]\nthen')).toEqual(['display \\[\na = b\n\\]']);
    expect(mathIn('$$\nx^2 \\\\ y\n$$')).toEqual(['display $$\nx^2 \\\\ y\n$$']);
    expect(mathIn('as $$x^2$$ shows')).toEqual(['display $$x^2$$']);
    expect(mathIn('- take \\(n\\)\n- **now \\(n - 1\\)**')).toEqual([
      'inline \\(n\\)',
      'inline \\(n - 1\\)',
    ]);
  });

  it('reads a math fence, and leaves LaTeX source and a formula it cannot parse as code', () => {
    expect(mathIn('```math\nx^2\n```')).toHaveLength(1);
    for (const s of ['```latex\nx^2\n```', '```tex\nx^2\n```', '```math\n\\foo{x}\n```']) {
      expect(mathIn(s)).toEqual([]);
      expect(lexMarkdown(s)[0]!.type).toBe('code');
    }
  });

  it.each([
    'it costs $5 and $10, or $5-$10',
    '$HOME and $PATH, $1 and $2',
    'kill $$; echo $$ > /tmp/a_$$',
    'mv /tmp/$$_x to /tmp/$$_y, or $$a_1$$b',
    'cheap $$ to $$$ places, $$-$$$',
    '\\[WIP\\] fix, see \\[1\\], \\[x\\] done, \\[file_name\\]',
    'match \\(foo\\) or call foo\\(x\\)',
    '`\\(x^2\\)` and `$$x^2$$`',
    '```sh\n$$x^2$$\n```',
    'an open \\(x^2 with no end',
    '\\[ x = 1\n\nnew paragraph \\]',
  ])('leaves alone: %s', source => {
    expect(mathIn(source)).toEqual([]);
  });
});
