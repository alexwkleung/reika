import { afterEach, describe, expect, it } from 'vitest';
import React from 'react';
import { Box } from 'ink';
import { cleanup, render } from 'ink-testing-library';
import stripAnsi from 'strip-ansi';
import { Input } from './Input.js';

afterEach(cleanup);

function draw(value: string, argumentHint: string | null, disabled = false) {
  const submitted: string[] = [];
  const app = render(
    <Box flexDirection="column" paddingX={1}>
      <Input
        value={value}
        onChange={() => {}}
        onSubmit={v => submitted.push(v)}
        disabled={disabled}
        mode="agent"
        suggesting={false}
        history={[]}
        argumentHint={argumentHint}
      />
    </Box>,
  );
  const rows = () =>
    (app.lastFrame() ?? '')
      .split('\n')
      .map(stripAnsi)
      .filter(l => l.startsWith('│'));
  return { app, rows, submitted };
}

const tick = () => new Promise(r => setTimeout(r, 30));

describe('Input argument hint', () => {
  it('draws the hint after the buffer, with the cursor on its first character', () => {
    const { app, rows } = draw('/issue ', '<number>');
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toContain('> /issue <number>');
    expect(app.lastFrame()).toContain('\x1b[7m<\x1b[27m');
  });

  it('keeps the hint in place when the cursor moves back into the buffer', async () => {
    const { app, rows } = draw('/issue ', '<number>');
    await tick();
    app.stdin.write('\x1b[D');
    await tick();
    expect(rows()[0]).toContain('> /issue');
    expect(stripAnsi(rows()[0]).replaceAll('\u00a0', ' ')).toContain('/issue <number>');
    expect(app.lastFrame()).not.toContain('\x1b[7m<\x1b[27m');
  });

  it('never submits the hint', async () => {
    const { app, submitted } = draw('/issue ', '<number>');
    await tick();
    app.stdin.write('\r');
    await tick();
    expect(submitted).toEqual(['/issue ']);
  });

  it('drops a hint that would wrap, and draws none while disabled', () => {
    const wide = draw('/issue ', `<${'n'.repeat(120)}>`);
    expect(wide.rows()).toHaveLength(1);
    expect(wide.rows()[0]).not.toContain('<n');
    expect(draw('/issue ', '<number>', true).rows()[0]).not.toContain('<number>');
  });
});
