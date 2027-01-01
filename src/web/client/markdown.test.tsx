import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { InlineMarkdown, Markdown, safeHref } from './Markdown.js';

const md = (text: string) => renderToStaticMarkup(<Markdown text={text} />);

describe('Markdown', () => {
  it('finishes open markup in live text only', () => {
    const live = renderToStaticMarkup(<Markdown text="see **the loo" live />);
    expect(live).toContain('<strong>the loo</strong>');
    expect(md('see **the loo')).toContain('**the loo');
  });

  it('renders headings, emphasis, inline code, hr and quotes', () => {
    const html = md('# Title\n\nSome *em*, **strong**, ~~gone~~ and `a<b>`.\n\n---\n\n> quoted');
    expect(html).toContain('<h1 class="md-heading">Title</h1>');
    expect(html).toContain('<em>em</em>');
    expect(html).toContain('<strong>strong</strong>');
    expect(html).toContain('<del>gone</del>');
    expect(html).toContain('<code class="md-inline-code">a&lt;b&gt;</code>');
    expect(html).toContain('<hr class="md-hr"/>');
    expect(html).toContain('<blockquote class="md-quote"><p>quoted</p></blockquote>');
  });

  it('renders ordered, nested and task lists', () => {
    const html = md('3. three\n4. four\n   - inner\n\n- [x] done\n- [ ] todo');
    expect(html).toContain('<ol start="3">');
    expect(html).toMatch(/<li><span>four<\/span><ul><li><span>inner<\/span><\/li><\/ul><\/li>/);
    expect(html).toContain(
      '<li class="md-task"><span><span class="md-task-box" aria-label="done">[x] </span>done</span>',
    );
    expect(html).toContain('aria-label="not done">[ ] </span>');
  });

  it("keeps a loose task item's box on the line of its text", () => {
    expect(md('1. [ ] one\n   - [ ] inner\n\n2. [x] two')).toContain(
      '<li class="md-task"><p><span class="md-task-box" aria-label="done">[x] </span>two</p></li>',
    );
  });

  it('renders a table inside its own scroll box', () => {
    const html = md('| a | b |\n|---|--:|\n| 1 | 2 |');
    expect(html).toContain('<div class="md-table-scroll"><table class="md-table">');
    expect(html).toContain('<th>a</th>');
    expect(html).toContain('<td class="md-align-right">2</td>');
  });

  it('renders a fenced block highlighted, and an unknown language as plain text', () => {
    expect(md('```ts\nconst x = 1;\n```')).toContain('<span class="hljs-keyword">const</span>');
    expect(md('```nosuchlang\n<b>x</b>\n```')).toContain(
      '<pre class="md-code"><code>&lt;b&gt;x&lt;/b&gt;</code></pre>',
    );
  });

  it('decodes the entities markdown source writes', () => {
    expect(md('a &amp; b')).toContain('<p>a &amp; b</p>');
  });

  it('opens http(s) and mailto links in a new tab, without opener or referrer', () => {
    const html = md('[docs](https://example.com/d) and <mailto:octocat@example.com>');
    expect(html).toContain(
      '<a class="md-link" href="https://example.com/d" target="_blank" rel="noopener noreferrer">docs</a>',
    );
    expect(html).toContain('href="mailto:octocat@example.com"');
  });
});

describe('Markdown: hostile input', () => {
  it('raw HTML blocks and inline tags stay literal text', () => {
    const html = md('<script>alert(1)</script>\n\nhi <img src=x onerror=alert(1)> there');
    expect(html).not.toMatch(/<script|<img/);
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('a javascript: or data: link is plain text showing the URL', () => {
    for (const href of [
      'javascript:alert(1)',
      'data:text/html,<b>x</b>',
      'vbscript:x',
      '/relative',
    ]) {
      const html = md(`[click](${href})`);
      expect(html).not.toContain('<a ');
      expect(html).toContain('md-link-plain');
      expect(html).toContain('click');
    }
  });

  it('an image is a link with its alt text, never an <img>', () => {
    const html = md('![a cat](https://example.com/cat.png)');
    expect(html).not.toContain('<img');
    expect(html).toContain('href="https://example.com/cat.png"');
    expect(html).toContain('[image: a cat]');
    expect(md('![x](javascript:alert(1))')).not.toContain('<a ');
  });

  it('HTML in a table cell stays text', () => {
    const html = md('| a |\n|---|\n| <b onclick="x">y</b> |');
    expect(html).not.toContain('<b ');
    expect(html).toContain('&lt;b onclick=&quot;x&quot;&gt;');
  });
});

// #1492: the formatting tags a reply writes in HTML are drawn as their markdown equivalents.
describe('Markdown: HTML formatting tags', () => {
  it('draws each tag as its markdown equivalent', () => {
    for (const [html, markdown] of [
      ['<b>word</b>', '**word**'],
      ['<strong>word</strong>', '**word**'],
      ['<i>word</i>', '*word*'],
      ['<em>word</em>', '*word*'],
      ['<s>word</s>', '~~word~~'],
      ['<del>word</del>', '~~word~~'],
      ['<code>word</code>', '`word`'],
    ]) {
      expect(md(html!)).toBe(md(markdown!));
    }
    expect(md('<b>word</b>')).toContain('<strong>word</strong>');
  });

  it('breaks the line at <br>, in a table cell too', () => {
    expect(md('one<br>two')).toContain('<p>one<br/>two</p>');
    expect(md('one</br>two')).toContain('<p>one<br/>two</p>');
    expect(md('| a |\n|---|\n| one<br>two |')).toContain('<td>one<br/>two</td>');
  });

  it('draws nothing for a break on a line of its own between blocks', () => {
    for (const br of ['<br>', '</br>', '<br><br>']) {
      expect(md(`para\n\n${br}\n\nnext`)).toBe(md('para\n\nnext'));
      expect(md(`${br}\n**bold**`)).toBe(md('**bold**'));
    }
  });

  it('keeps <br> as text inside <code>', () => {
    expect(md('use <code>a<br>b</code>')).toContain(
      '<code class="md-inline-code">a&lt;br&gt;b</code>',
    );
  });

  it('keeps an unclosed tag, and a stray closer, as literal text', () => {
    expect(md('see <b>the loo')).toContain('<p>see &lt;b&gt;the loo</p>');
    expect(md('one</b> two')).toContain('<p>one&lt;/b&gt; two</p>');
  });

  it('keeps tags that are not markdown equivalents as literal text', () => {
    // What a reply means by these is the text itself: "wrap it in `<Box>`", "pass `<name>`".
    const escaped = (text: string) =>
      text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    for (const text of [
      'wrap it in <Box>',
      'pass <name>',
      '<script>alert(1)</script>',
      'hi <img src=x onerror=alert(1)> there',
      '<b onclick="x">y</b>',
      'x <constructor>kept</constructor> y',
      'wrap it in <Code>text</Code>',
    ]) {
      const html = md(text);
      expect(html).not.toMatch(/<(?:Box|name|script|img|b|constructor|code)\b/);
      expect(html).toContain(escaped(text));
    }
  });
});

describe('safeHref and InlineMarkdown', () => {
  it('admits only three schemes', () => {
    expect(safeHref('https://example.com')).toBe('https://example.com');
    expect(safeHref('HTTP://EXAMPLE.COM')).toBe('HTTP://EXAMPLE.COM');
    expect(safeHref('mailto:a@example.com')).toBe('mailto:a@example.com');
    expect(safeHref(' javascript:alert(1)')).toBeNull();
    expect(safeHref('java\tscript:alert(1)')).toBeNull();
    expect(safeHref('file:///etc/passwd')).toBeNull();
  });

  it('renders one line with code spans and no blocks', () => {
    const html = renderToStaticMarkup(<InlineMarkdown text="Edit `a.ts` **now**" />);
    expect(html).toBe('Edit <code class="md-inline-code">a.ts</code> <strong>now</strong>');
  });

  it('draws a <br> as a space', () => {
    const html = renderToStaticMarkup(<InlineMarkdown text="Edit it<br>then <b>run<br>test</b>" />);
    expect(html).toBe('Edit it then <strong>run test</strong>');
  });
});

describe('math', () => {
  it('builds MathML, inline and display', () => {
    expect(md('Take \\(x_i^2\\) now')).toContain(
      '<math display="inline"><msubsup><mi>x</mi><mi>i</mi><mn>2</mn></msubsup></math>',
    );
    expect(md('\\[\n\\frac{a}{b}\n\\]')).toContain(
      '<math display="block"><mfrac><mi>a</mi><mi>b</mi></mfrac></math>',
    );
    expect(md('$$\\sum_{i}^n x$$')).toContain('<munderover><mo>∑</mo>');
  });

  it('shows math it cannot parse as written, and markup inside math as text', () => {
    expect(md('Take \\(\\foo{x}\\) now')).toContain('Take \\(\\foo{x}\\) now');
    expect(md('\\(\\text{<img src=x>} = 1\\)')).toContain('<mtext>&lt;img src=x&gt;</mtext>');
  });

  it('draws single-dollar math beside a price', () => {
    const html = md('for $5, $x^2$ is');
    expect(html).toContain('for $5, <math display="inline"><msup>');
  });

  it('leaves prices and shell variables alone', () => {
    expect(md('it costs $5 and $10, $HOME')).toContain('it costs $5 and $10, $HOME');
  });
});
