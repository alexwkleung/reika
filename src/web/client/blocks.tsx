import { supplyTableDelimiters } from '../../display/livemarkdown.js';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { turnEndLabel } from '../../display/format.js';
import { unicodeGlyphs } from '../../display/glyphs.js';
import type { PlanChecks } from '../../types.js';
import { Markdown } from './Markdown.js';

// Blocks that both a committed row and the live turn draw, so a streamed block and the row it
// commits as look the same.

// The TUI's markers, always the unicode set: a browser has the fonts. Text, so they read and copy
// as the terminal's do. `dialogCall` is the bare mark; the TUI's `call` adds a selector a terminal
// needs to keep it one column.
export const GLYPH = {
  call: unicodeGlyphs.dialogCall,
  toolResult: unicodeGlyphs.toolResult,
  notice: unicodeGlyphs.notice,
  noticeWarn: unicodeGlyphs.noticeWarn,
  check: unicodeGlyphs.check,
  next: unicodeGlyphs.next,
  shell: '$',
} as const;

// The window is capped in transcript.css to the transcript viewport less the "Thinking" header and a
// few rows of air above it (--reika-transcript-h). A committed thought longer than that shows the
// toggle once the window measures it overflowing: source lines alone cannot say, since the cap is
// the viewport's height.

// Blank-line runs and edge whitespace would become empty rows inside the bar (ui/Scrollback.tsx
// reasoningLines does the same).
export function reasoningText(text: string): string {
  return text.replace(/\n\s*\n/g, '\n').replace(/^\s*\n|\s+$/g, '');
}

// A fixed window onto the end of a thought: it grows to the transcript viewport less the header and
// then holds that height, newest text at the bottom, the oldest fading out at the top once it
// overflows. The live block and the row it commits as share it, so neither streaming nor the commit
// moves its text (with a plan under it, the commit adds rows at the top; transcript.css). A tail of the last few lines changed height with every wrap, and the block and everything under
// it jumped as it streamed.
export function ReasoningWindow({
  text,
  className = '',
  live,
  onOverflow,
}: {
  text: string;
  className?: string;
  live?: boolean;
  onOverflow?: (full: boolean) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  // The overflow is off the top, which scrollHeight does not count, so the heights are compared.
  const [full, setFull] = useState(false);
  const measure = useCallback(() => {
    // Hidden behind its opened <details>, both heights read 0, and "fits" would remove the toggle.
    if (!box.current || !body.current || box.current.clientHeight === 0) return;
    const over = body.current.offsetHeight > box.current.clientHeight + 1;
    setFull(over);
    onOverflow?.(over);
  }, [onOverflow]);
  useLayoutEffect(measure, [text, measure]);
  // The cap follows the viewport, so a thought that fitted can be clipped later with no new text.
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined' || !box.current || !body.current) return;
    const watch = new ResizeObserver(measure);
    watch.observe(box.current);
    watch.observe(body.current);
    return () => watch.disconnect();
  }, [measure]);
  return (
    <div
      ref={box}
      className={`reasoning-window${full ? ' reasoning-window--full' : ''}${className ? ` ${className}` : ''}`}
    >
      <div ref={body} className="reasoning-text">
        <ReasoningMarkdown text={text} live={live} />
      </div>
    </div>
  );
}

// The reply's markdown, flattened in CSS as the TUI flattens it (renderReasoningMarkdown): bullets,
// link text and no fence lines or `**`, but muted, uncoloured and without the gaps between blocks.
// Parsed from the text as written: blank lines are what separate its paragraphs.
function ReasoningMarkdown({ text, live }: { text: string; live?: boolean }) {
  return (
    <div className="reasoning-md">
      <Markdown text={supplyTableDelimiters(text.trim())} live={live} />
    </div>
  );
}

// The whole thought behind a native <details>, so expanding needs no state of ours. Live, it has
// no toggle yet: the thought is still arriving.
export function ReasoningBlock({
  text,
  tone = 'reasoning',
  live = false,
}: {
  text: string;
  tone?: 'reasoning' | 'info';
  live?: boolean;
}) {
  const shown = reasoningText(text);
  const lines = shown.split('\n');
  const label = <span className="reasoning-label">Thinking</span>;
  // The cap is the viewport, not a row count, so only the rendered overflow knows a thought is
  // longer than its window; a short thought stays headless of any toggle.
  const [overflows, setOverflows] = useState(false);
  const long = !live && overflows;
  const details = useRef<HTMLDetailsElement>(null);
  return (
    <div className={`reasoning reasoning--${tone}${live ? ' reasoning--live' : ''}`}>
      {long ? (
        <details className="reasoning-details" ref={details}>
          <summary>
            {label}
            <span className="reasoning-toggle">
              {`${lines.length} lines`}
              <svg className="reasoning-chevron" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M6 4l4 4-4 4" />
              </svg>
            </span>
          </summary>
          <div className="reasoning-text">
            <ReasoningMarkdown text={text} />
          </div>
        </details>
      ) : (
        <div className="reasoning-head">{label}</div>
      )}
      {/* The faded preview opens the whole thought too: it is what the eye lands on. The summary
          above stays the keyboard's way in, so this is a pointer shortcut only. One wrapper either
          way, so the window is not remounted when a measured overflow turns the toggle on. */}
      <div
        className={long ? 'reasoning-tail-toggle' : undefined}
        onClick={
          long
            ? () => {
                if (details.current && window.getSelection?.()?.isCollapsed !== false) {
                  details.current.open = true;
                }
              }
            : undefined
        }
      >
        <ReasoningWindow
          text={text}
          className="reasoning-tail"
          onOverflow={setOverflows}
          live={live}
        />
      </div>
    </div>
  );
}

// Assistant prose wears the call glyph in a quieter colour, so a turn reads as one sequence of
// steps (#497).
export function Prose({ text, live }: { text: string; live?: boolean }) {
  return (
    <div className="prose">
      <span className="prose-marker" aria-hidden="true">
        {GLYPH.call}
      </span>
      <Markdown text={text} live={live} />
    </div>
  );
}

// A compaction note behind one info bar: its Thinking, then the note under a label (#498).
export function NoteBlock({
  note,
  reasoning,
  live,
}: {
  note: string;
  reasoning?: string;
  live?: boolean;
}) {
  return (
    <div className="note">
      {reasoning ? <ReasoningBlock text={reasoning} tone="info" live={live} /> : null}
      {note.trim() ? (
        <div className="note-body">
          <div className="note-label">Compaction note</div>
          <Markdown text={note} live={live} />
        </div>
      ) : null}
    </div>
  );
}

export function WorkedRow({
  durationMs,
  interrupted,
}: {
  durationMs: number;
  interrupted?: boolean;
}) {
  return (
    <div className={interrupted ? 'row row-worked row-interrupted' : 'row row-worked'}>
      <span className="row-worked-marker" aria-hidden="true">
        ■
      </span>
      {turnEndLabel(durationMs, interrupted)}
    </div>
  );
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function Section({ head, items, hint }: { head: string; items: string; hint: string }) {
  return (
    <div className="checks-section">
      <div className="checks-head">{head}</div>
      <Markdown text={items} />
      <div className="checks-hint">{hint}</div>
    </div>
  );
}

// The plan-commit grounding checks under the plan, in the caution colour (Scrollback
// PlanChecksBlock): the same findings the model reads, cut off the prose above.
export function PlanChecksBlock({ checks }: { checks: PlanChecks }) {
  const sections: ReactNode[] = [];
  if (checks.missing.length > 0) {
    sections.push(
      <Section
        key="missing"
        head={`${plural(checks.missing.length, 'reference')} not found in the codebase:`}
        items={checks.missing.map(s => `\`${s}\``).join(', ')}
        hint="May be new code, or renamed or misremembered. The agent is told to confirm them against the real files before editing."
      />,
    );
  }
  if (checks.deadUrls.length > 0) {
    sections.push(
      <Section
        key="urls"
        head={`${plural(checks.deadUrls.length, 'link')} did not resolve:`}
        items={checks.deadUrls.map(d => `\`${d.url}\` (${d.error})`).join(', ')}
        hint="Likely wrong or invented. The agent is told not to rely on them."
      />,
    );
  }
  return (
    <div className="checks">
      <div className="checks-label">Plan check</div>
      {sections}
    </div>
  );
}
