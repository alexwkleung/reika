import { render } from 'ink-testing-library';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionEntry } from '../store/sessions.js';
import { ResumeSelect } from './ResumeSelect.js';

const entries: SessionEntry[] = Array.from({ length: 200 }, (_, i) => ({
  path: `/repo/s${i}.jsonl`,
  title: `session ${i}`,
  savedAt: new Date(2026, 8, 1 + (i % 28), i % 24, i % 60).toISOString(),
  messageCount: i,
}));

describe('ResumeSelect', () => {
  afterEach(() => vi.restoreAllMocks());

  // A project collects hundreds of sessions, and formatting every stamp on every arrow key was
  // the picker's whole cost — the stamps are formatted once per list.
  it('formats the list once, not on every cursor move', () => {
    // `format` is an accessor: reading it is what formatting a stamp costs, so the read count is the
    // number of stamps formatted. The lib types it as a method, hence the re-typed prototype.
    const proto = Intl.DateTimeFormat.prototype as unknown as { format: string };
    const spy = vi.spyOn(proto, 'format', 'get');
    const { rerender } = render(<ResumeSelect entries={entries} selectedIndex={0} heading="x" />);
    const afterMount = spy.mock.calls.length;
    for (let sel = 1; sel <= 20; sel++) {
      rerender(<ResumeSelect entries={entries} selectedIndex={sel} heading="x" />);
    }
    expect(afterMount).toBe(entries.length);
    expect(spy.mock.calls.length).toBe(afterMount);
  });

  it('keeps the stamp column one width as the window scrolls', () => {
    const { lastFrame, rerender } = render(
      <ResumeSelect entries={entries} selectedIndex={0} heading="x" />,
    );
    const titleColumn = (frame: string) =>
      frame
        .split('\n')
        .filter(l => l.includes('session '))
        .map(l => l.indexOf('session '));
    const first = titleColumn(lastFrame() ?? '');
    rerender(<ResumeSelect entries={entries} selectedIndex={150} heading="x" />);
    const later = titleColumn(lastFrame() ?? '');
    expect(new Set([...first, ...later]).size).toBe(1);
  });

  it('keeps a wide title on one row', () => {
    const wide = entries.slice(0, 8).map(e => ({ ...e, title: '修复这个文件里的错误'.repeat(12) }));
    const { lastFrame } = render(<ResumeSelect entries={wide} selectedIndex={0} heading="x" />);
    const rows = (lastFrame() ?? '').split('\n').filter(l => l.includes('修'));
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row).toMatch(/\d+ msgs?\b/);
  });

  it('marks a session holding a chat or a basic conversation', () => {
    const tagged: SessionEntry[] = [
      { ...entries[2]!, title: 'one', basic: true },
      { ...entries[3]!, title: 'two', chat: true, basic: true },
    ];
    const { lastFrame } = render(<ResumeSelect entries={tagged} selectedIndex={0} heading="x" />);
    expect(lastFrame()).toContain('2 msgs · basic');
    expect(lastFrame()).toContain('3 msgs · chat · basic');
  });

  it('says which folder a session from another worktree was in (#1426)', () => {
    const one = {
      path: '/h/a.jsonl',
      title: 'from one',
      savedAt: new Date(2026, 8, 22).toISOString(),
      messageCount: 2,
      cwd: '/repo/app-one',
    };
    const other = render(
      <ResumeSelect entries={[one]} selectedIndex={0} heading="x" currentCwd="/repo/app" />,
    );
    expect(other.lastFrame()).toContain('/repo/app-one');
    other.unmount();

    const same = render(
      <ResumeSelect
        entries={[{ ...one, cwd: '/repo/app' }]}
        selectedIndex={0}
        heading="x"
        currentCwd="/repo/app"
      />,
    );
    expect(same.lastFrame()).not.toContain('/repo/app');
  });
});
