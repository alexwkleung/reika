import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { Box } from 'ink';
import { render } from 'ink-testing-library';
import type wrapAnsi from 'wrap-ansi';
import type { PlanStep } from '../agent/plantrack.js';
import type { ApprovalRequest } from '../types.js';
import type * as MarkdownModule from './markdown.js';
import type * as TermtextModule from './termtext.js';

// What the live region pays for when nothing about a block changed. App owns the stream state, so
// every 33ms flush of a turn re-renders the scrollback, the plan checklist, the input box and any
// dialog with them; each of these holds its work on its own arguments instead. Count the passes
// and prove a repaint with the inputs it already had is free — the thing that breaks silently if
// a memo loses a key or gets a dependency array that changes every render.
const counts = vi.hoisted(() => ({ sanitize: 0, inline: 0, wrap: 0 }));

vi.mock('./termtext.js', async importOriginal => {
  const actual = await importOriginal<typeof TermtextModule>();
  return {
    ...actual,
    sanitizeTerminalText: (text: string) => {
      counts.sanitize++;
      return actual.sanitizeTerminalText(text);
    },
  };
});

vi.mock('./markdown.js', async importOriginal => {
  const actual = await importOriginal<typeof MarkdownModule>();
  return {
    ...actual,
    renderInlineMarkdown: (text: string) => {
      counts.inline++;
      return actual.renderInlineMarkdown(text);
    },
  };
});

// Counted for the input box, which wraps its own buffer with wrap-ansi rather than through
// layout.ts's cache. Ink's own wrap of a frame is not counted here: it does not reach wrap-ansi on
// a repaint whose text has not changed (pinned by the assertion below, which would fail otherwise).
vi.mock('wrap-ansi', async importOriginal => {
  const actual = await importOriginal<{ default: typeof wrapAnsi }>();
  const wrap = actual.default;
  return {
    default: (...args: Parameters<typeof wrap>) => {
      counts.wrap++;
      return wrap(...args);
    },
  };
});

const { DiffView } = await import('./DiffView.js');
const { Approval } = await import('./Approval.js');
const { PlanProgress } = await import('./PlanProgress.js');
const { Input } = await import('./Input.js');

const DIFF = [
  '  const alpha = one(1);',
  '+ const beta = two(2);',
  '- const gamma = three(3);',
  '  const delta = four(4);',
].join('\n');

describe('repaints with unchanged inputs', () => {
  it('DiffView parses and fits the hunk once, not once per frame', () => {
    const props = {
      diff: DIFF,
      path: 'src/example.ts',
      maxWidth: 80,
      startLine: 1,
      oldStartLine: 1,
      maxRows: 20,
    };
    const app = render(<DiffView {...props} />);
    const after = counts.sanitize;
    expect(after).toBeGreaterThan(0);
    app.rerender(<DiffView {...props} />);
    app.rerender(<DiffView {...props} />);
    expect(counts.sanitize).toBe(after);
    // A new diff is a new parse.
    app.rerender(<DiffView {...props} diff={`${DIFF}\n+ const epsilon = five(5);`} />);
    expect(counts.sanitize).toBeGreaterThan(after);
  });

  it('the approval command preview scrubs and fits once until the command changes', () => {
    const dialog = (preview: string) => (
      <Approval
        request={{ tool: 'bash', subject: '~/repo', preview } as ApprovalRequest}
        selectedIndex={0}
        width={80}
        rows={40}
      />
    );
    const command = 'for f in *.ts; do\n  grep -n needle "$f"\ndone';
    const app = render(dialog(command));
    const after = counts.sanitize;
    expect(after).toBeGreaterThan(0);
    // Every keystroke in the decline field and every hold-ease frame (32ms) repaints the dialog.
    app.rerender(dialog(command));
    app.rerender(dialog(command));
    expect(counts.sanitize).toBe(after);
    // A different command is a new fit and a new paint.
    app.rerender(dialog(`${command}\necho done`));
    expect(counts.sanitize).toBeGreaterThan(after);
  });

  it('PlanProgress keeps each step label across a repaint of the same steps', () => {
    const steps: PlanStep[] = [
      {
        n: 1,
        text: 'Read `src/ui/Input.tsx`',
        paths: [],
        snippets: [],
        commands: [],
        done: true,
        waived: false,
      },
      {
        n: 2,
        text: 'Wrap the buffer **once**',
        paths: [],
        snippets: [],
        commands: [],
        done: false,
        waived: false,
      },
    ];
    const app = render(<PlanProgress steps={steps} />);
    const after = counts.inline;
    expect(after).toBe(steps.length);
    app.rerender(<PlanProgress steps={steps} />);
    app.rerender(<PlanProgress steps={steps} />);
    expect(counts.inline).toBe(after);
    // A step flipping replaces the array the controller holds, so the labels are rebuilt once.
    app.rerender(
      <PlanProgress steps={steps.map((s, i) => (i === 1 ? { ...s, done: true } : s))} />,
    );
    expect(counts.inline).toBe(after + steps.length);
  });

  it('the input box wraps its buffer once until the buffer or the box changes', () => {
    const box = (value: string) => (
      <Box flexDirection="column" paddingX={1}>
        <Input
          value={value}
          onChange={() => {}}
          onSubmit={() => {}}
          disabled={false}
          mode="agent"
          suggesting={false}
          history={[]}
        />
      </Box>
    );
    const app = render(box('a prompt that is long enough to be worth not rewrapping'));
    const after = counts.wrap;
    expect(after).toBeGreaterThan(0);
    // A repaint is what the stream's 33ms flush, the elapsed clock and the cursor blink all do.
    app.rerender(box('a prompt that is long enough to be worth not rewrapping'));
    app.rerender(box('a prompt that is long enough to be worth not rewrapping'));
    expect(counts.wrap).toBe(after);
    // A keystroke is a new buffer and wraps again.
    app.rerender(box('a prompt that is long enough to be worth not rewrapping!'));
    expect(counts.wrap).toBeGreaterThan(after);
  });
});
