import { describe, expect, it } from 'vitest';
import { parseMath } from './math.js';
import { mathToText } from './mathtext.js';

const text = (source: string) => {
  const tree = parseMath(source);
  return tree && mathToText(tree);
};
const tex = String.raw;

describe('mathToText', () => {
  it.each([
    [tex`\sum_{i=1}^n x_i^2`, '∑ᵢ₌₁ⁿ xᵢ²'],
    [tex`x = \frac{-b \pm \sqrt{b^2 - 4ac}}{2a}`, 'x = (−b ± √(b² − 4ac))/(2a)'],
    [tex`\frac{1}{2}x + \frac{dy}{dx}`, '1/2 x + dy/dx'],
    [tex`\frac{|A \cap B|}{|A \cup B|}`, '|A ∩ B|/|A ∪ B|'],
    [tex`O(n \log n)`, 'O(n log n)'],
    [tex`\lim_{x \to 0} \frac{\sin x}{x} = 1`, 'lim_(x→0) (sin x)/x = 1'],
    [tex`\int_0^\infty e^{-x^2}\,dx`, '∫₀^∞ e^(−x²) dx'],
    [tex`\theta_t - \eta \nabla_\theta J(\theta)`, 'θₜ − η∇_θ J(θ)'],
    [tex`\left( \frac{a}{b} \right)^2 = -1`, '(a/b)² = −1'],
    [tex`a \equiv b \pmod{n}`, 'a ≡ b (mod n)'],
    [tex`f'(x), A^T, 90^\circ`, 'f′(x), Aᵀ, 90°'],
    [tex`\hat{x} \in \mathbb{R}^n`, 'x̂ ∈ ℝⁿ'],
    [tex`\sqrt[3]{x+1}`, '∛(x + 1)'],
    [tex`\text{loss} = 5\%`, 'loss = 5%'],
    [tex`\boxed{42}`, '42'],
    [tex`\begin{pmatrix} a & b \\ c & d \end{pmatrix}`, '(a, b; c, d)'],
  ])('%s', (source, drawn) => {
    expect(text(source)?.normalize('NFC')).toBe(drawn.normalize('NFC'));
  });

  it('keeps the TeX spelling of a script Unicode has no letter for', () => {
    expect(text('x_b')).toBe('x_b');
    expect(text('x_{bc}')).toBe('x_(bc)');
  });

  it('gives each aligned row a line, lined up at the first &', () => {
    expect(text(tex`\begin{aligned} a &= b + c \\ &= d \end{aligned}`)).toBe('a = b + c\n  = d');
  });
});

describe('parseMath', () => {
  it('rejects the whole formula over one part it does not know', () => {
    for (const s of [
      tex`x + \unknown{y}`,
      tex`\frac{a}`,
      '{a',
      'a}',
      'x_',
      'x_1_2',
      tex`\left( a`,
      tex`\begin{foo} a \end{foo}`,
      tex`\begin{matrix} a \end{pmatrix}`,
      'a # b',
    ])
      expect(parseMath(s), s).toBeNull();
  });

  it('gives up on deep nesting and on a very long source instead of overflowing', () => {
    expect(parseMath('{'.repeat(1900) + 'x' + '}'.repeat(1900))).toBeNull();
    expect(parseMath('x^'.repeat(1900) + 'x')).toBeNull();
    expect(parseMath('x'.repeat(5000))).toBeNull();
  });
});
