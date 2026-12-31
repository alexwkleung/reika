import type { MarkedToken, Token, Tokens } from 'marked';
import { memo, type ReactNode } from 'react';
import { isDiagramFence } from '../../display/diagramfence.js';
import { groupHtmlTags, type HtmlFormat, type HtmlNode } from '../../display/htmltags.js';
import { completeLiveMarkdown } from '../../display/livemarkdown.js';
import { lexInlineMarkdown, lexMarkdown, type MathToken } from '../../display/mathtokens.js';
import { Diagram } from './Diagram.js';
import { highlightCode } from './highlight.js';
import { MathFormula } from './MathFormula.js';
import './markdown.css';

// Markdown from marked's TOKENS to React elements, never from its HTML output: every string in a
// token reaches the page as text. Raw HTML stays literal, only http(s)/mailto links become anchors,
// and an image is a link to it.

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
};

// marked leaves entities in text as written; `&amp;` in markdown source means `&`.
function decode(text: string): string {
  return text.replace(/&(?:amp|lt|gt|quot|#39);/g, e => ENTITIES[e]!);
}

const LINK_SCHEMES = new Set(['http:', 'https:', 'mailto:']);

export function safeHref(href: string): string | null {
  try {
    return LINK_SCHEMES.has(new URL(href).protocol) ? href : null;
  } catch {
    return null;
  }
}

function Link({ href, children }: { href: string; children: ReactNode }) {
  const safe = safeHref(href);
  if (!safe) {
    return (
      <span className="md-link-plain">
        {children}
        {` (${href})`}
      </span>
    );
  }
  return (
    <a className="md-link" href={safe} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

// `oneLine` draws a line break as a space, for a plan step.
function inline(tokens: Token[] | undefined, key: string, oneLine = false): ReactNode[] {
  return htmlNodes(groupHtmlTags(tokens ?? [], htmlTagText), key, oneLine);
}

function htmlTagText(token: Token): string | null {
  return token.type === 'html' ? token.text : null;
}

// The few formatting tags a reply writes in HTML are drawn as their markdown equivalents (#1492):
// React elements, never markup, and no attribute of the tag's own reaches the page. Every other tag
// (and any that has not closed) falls through to span as literal text.
function htmlNodes(nodes: HtmlNode<Token>[], key: string, oneLine: boolean): ReactNode[] {
  return nodes.map((node, i) => {
    if (node.kind === 'br') return oneLine ? ' ' : <br key={`${key}.${i}`} />;
    if (node.kind === 'format')
      return format(node.format, htmlNodes(node.children, `${key}.${i}`, oneLine), `${key}.${i}`);
    return span(node.item as MarkedToken, `${key}.${i}`, oneLine);
  });
}

function format(kind: HtmlFormat, children: ReactNode[], key: string): ReactNode {
  switch (kind) {
    case 'strong':
      return <strong key={key}>{children}</strong>;
    case 'em':
      return <em key={key}>{children}</em>;
    case 'del':
      return <del key={key}>{children}</del>;
    case 'code':
      return (
        <code key={key} className="md-inline-code">
          {children}
        </code>
      );
  }
}

function span(token: MarkedToken | MathToken, key: string, oneLine: boolean): ReactNode {
  switch (token.type) {
    case 'math':
      return token.tree ? (
        <MathFormula key={key} tree={token.tree} display={token.display && !oneLine} />
      ) : (
        token.raw
      );
    case 'text':
      return token.tokens ? (
        <span key={key}>{inline(token.tokens, key, oneLine)}</span>
      ) : (
        decode(token.text)
      );
    case 'escape':
      return token.text;
    case 'strong':
      return <strong key={key}>{inline(token.tokens, key, oneLine)}</strong>;
    case 'em':
      return <em key={key}>{inline(token.tokens, key, oneLine)}</em>;
    case 'del':
      return <del key={key}>{inline(token.tokens, key, oneLine)}</del>;
    case 'codespan':
      return (
        <code key={key} className="md-inline-code">
          {token.text}
        </code>
      );
    case 'br':
      return oneLine ? ' ' : <br key={key} />;
    case 'link':
      return (
        <Link key={key} href={token.href}>
          {inline(token.tokens, key, oneLine)}
        </Link>
      );
    case 'image':
      return (
        <Link key={key} href={token.href}>
          {`[image: ${decode(token.text) || token.href}]`}
        </Link>
      );
    case 'html':
      return token.text;
    default:
      return 'raw' in token ? (token as { raw: string }).raw : '';
  }
}

function listItem(item: Tokens.ListItem, key: string): ReactNode {
  if (!item.task) return <li key={key}>{blocks(item.tokens, key, !item.loose)}</li>;
  const box = (
    <span className="md-task-box" aria-label={item.checked ? 'done' : 'not done'}>
      {item.checked ? '[x] ' : '[ ] '}
    </span>
  );
  // Inside the item's first paragraph: beside it, a loose item's <p> starts a line below the box.
  const [first, ...rest] = item.tokens as MarkedToken[];
  const leads = first?.type === 'text' || first?.type === 'paragraph';
  return (
    <li key={key} className="md-task">
      {leads ? block(first, `${key}.lead`, !item.loose, box) : box}
      {blocks(leads ? rest : item.tokens, key, !item.loose)}
    </li>
  );
}

function block(
  token: MarkedToken | MathToken,
  key: string,
  tight: boolean,
  lead?: ReactNode,
): ReactNode {
  switch (token.type) {
    case 'math':
      return token.tree ? (
        <MathFormula key={key} tree={token.tree} display />
      ) : (
        <pre key={key} className="md-code">
          <code>{token.raw.trim()}</code>
        </pre>
      );
    case 'space':
      return null;
    case 'paragraph':
      return (
        <p key={key}>
          {lead}
          {inline(token.tokens, key)}
        </p>
      );
    case 'text':
      // A tight list item's text: no paragraph margin.
      return tight ? (
        <span key={key}>
          {lead}
          {token.tokens ? inline(token.tokens, key) : decode(token.text)}
        </span>
      ) : (
        <p key={key}>
          {lead}
          {token.tokens ? inline(token.tokens, key) : decode(token.text)}
        </p>
      );
    case 'heading': {
      const Tag = `h${Math.min(6, Math.max(1, token.depth))}` as 'h1';
      return (
        <Tag key={key} className="md-heading">
          {inline(token.tokens, key)}
        </Tag>
      );
    }
    case 'code': {
      const code = (
        <pre key={key} className="md-code">
          <code>{highlightCode(token.text, token.lang)}</code>
        </pre>
      );
      return isDiagramFence(token.lang, token.raw) ? (
        <Diagram key={key} source={token.text} code={code} />
      ) : (
        code
      );
    }
    case 'hr':
      return <hr key={key} className="md-hr" />;
    case 'blockquote':
      return (
        <blockquote key={key} className="md-quote">
          {blocks(token.tokens, key)}
        </blockquote>
      );
    case 'list': {
      const items = token.items.map((item, i) => listItem(item, `${key}.${i}`));
      return token.ordered ? (
        <ol key={key} start={typeof token.start === 'number' ? token.start : undefined}>
          {items}
        </ol>
      ) : (
        <ul key={key}>{items}</ul>
      );
    }
    case 'table':
      return (
        <div key={key} className="md-table-scroll">
          <table className="md-table">
            <thead>
              <tr>
                {token.header.map((cell, i) => (
                  <th key={i} className={cell.align ? `md-align-${cell.align}` : undefined}>
                    {inline(cell.tokens, `${key}.h${i}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {token.rows.map((row, r) => (
                <tr key={r}>
                  {row.map((cell, i) => (
                    <td key={i} className={cell.align ? `md-align-${cell.align}` : undefined}>
                      {inline(cell.tokens, `${key}.${r}.${i}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case 'html':
      return (
        <p key={key} className="md-raw">
          {token.text.trim()}
        </p>
      );
    default:
      return 'raw' in token ? <p key={key}>{(token as { raw: string }).raw}</p> : null;
  }
}

function blocks(tokens: Token[], key: string, tight = false): ReactNode[] {
  return tokens.map((t, i) => block(t as MarkedToken, `${key}.${i}`, tight));
}

function lex(text: string): Token[] | null {
  try {
    return lexMarkdown(text);
  } catch {
    return null;
  }
}

// `live` is text still streaming: its open markup is finished first, as the TUI does.
export const Markdown = memo(function Markdown({
  text,
  live = false,
}: {
  text: string;
  live?: boolean;
}) {
  const tokens = lex(live ? completeLiveMarkdown(text) : text);
  return <div className="md">{tokens ? blocks(tokens, 'm') : <p>{text}</p>}</div>;
});

// One line of inline markdown (a plan step): code spans and emphasis, no blocks.
export function InlineMarkdown({ text }: { text: string }) {
  try {
    return <>{inline(lexInlineMarkdown(text), 'i', true)}</>;
  } catch {
    return <>{text}</>;
  }
}
