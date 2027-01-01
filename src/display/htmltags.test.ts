import { describe, expect, it } from 'vitest';
import { groupHtmlTags, htmlTag, type HtmlNode } from './htmltags.js';

// Inline tokens as marked would hand them over: a tag is its own token, and its text another.
const tokens = (text: string) => text.split(/(<[^>]+>)/).filter(s => s.length > 0);
const tagOf = (item: string) => (item.startsWith('<') ? item : null);

// A node as a string: formatting as `kind(children)`, a line break as `\n`, everything else itself.
function show(nodes: HtmlNode<string>[]): string {
  return nodes
    .map(n =>
      n.kind === 'item' ? n.item : n.kind === 'br' ? '\n' : `${n.format}(${show(n.children)})`,
    )
    .join('');
}

const group = (text: string) => show(groupHtmlTags(tokens(text), tagOf));

describe('htmlTag', () => {
  it('reads the formatting tags and their closers', () => {
    expect(htmlTag('<b>')).toEqual({ kind: 'open', format: 'strong' });
    expect(htmlTag('</strong>')).toEqual({ kind: 'close', format: 'strong' });
    expect(htmlTag('<i>')).toEqual({ kind: 'open', format: 'em' });
    expect(htmlTag('</em>')).toEqual({ kind: 'close', format: 'em' });
    expect(htmlTag('<s>')).toEqual({ kind: 'open', format: 'del' });
    expect(htmlTag('</del>')).toEqual({ kind: 'close', format: 'del' });
    expect(htmlTag('<code>')).toEqual({ kind: 'open', format: 'code' });
    expect(htmlTag('</code>')).toEqual({ kind: 'close', format: 'code' });
  });

  it('reads <br> however it is written', () => {
    for (const tag of ['<br>', '<br/>', '<br />', '<BR>', '</br>', '</BR>'])
      expect(htmlTag(tag)).toEqual({ kind: 'br' });
  });

  it('leaves every other tag, and any tag with an attribute, as text', () => {
    for (const tag of [
      '<kbd>',
      '<sub>',
      '<Box>',
      '<name>',
      '<script>',
      '<img onerror=alert(1)>',
      '<b onclick="x">',
      '<b class="x">',
      '<!-- note -->',
      '<b/>',
      '<constructor>',
      '<Code>',
      '</Strong>',
      '<Br />',
      '</Br>',
    ]) {
      expect(htmlTag(tag)).toBeNull();
    }
  });
});

describe('groupHtmlTags', () => {
  it('pairs a tag with its closer, nesting included', () => {
    expect(group('a <b>one <i>two</i> three</b> tail')).toBe('a strong(one em(two) three) tail');
  });

  it('pairs each of the formatting tags', () => {
    expect(group('<strong>x</strong><em>y</em><del>z</del><code>w</code>')).toBe(
      'strong(x)em(y)del(z)code(w)',
    );
  });

  it('breaks the line at <br>, which needs no closer', () => {
    expect(group('one<br>two<br/>three')).toBe('one\ntwo\nthree');
  });

  it('keeps <br> literal inside a code span, however deep, and only there', () => {
    expect(group('<code><br></code>')).toBe('code(<br>)');
    expect(group('<code><b>a<br>b</b></code><br>c')).toBe('code(strong(a<br>b))\nc');
    expect(group('<code>a<br>b')).toBe('<code>a\nb');
  });

  it('leaves a tag still streaming literal, with the text after it', () => {
    expect(group('see <b>the loo')).toBe('see <b>the loo');
    expect(group('<b>one <i>two')).toBe('<b>one <i>two');
  });

  it('leaves a stray closer literal', () => {
    expect(group('one</b> two')).toBe('one</b> two');
  });

  it('gives back a span that closed around a tag that never did', () => {
    expect(group('<b>one <i>two</b> three')).toBe('strong(one <i>two) three');
    expect(group('<b><b>x</b>')).toBe('<b>strong(x)');
  });
});
