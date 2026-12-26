import { formatDurationMs, formatTokensPerSecond, kFormat } from '../display/format.js';

// `reika debug` (#1343): the REIKA_DEBUG log in plain words. A fold over the log's lines, one call per
// line, so a finished log and one still being written read the same. Rows come out as soon as their
// line does: a lost cache is worth knowing while the prefill it causes is still running.
//
// Verdicts only where a line's meaning is settled. The entropy/KL lines are skipped on purpose: they
// have no threshold (#134), and `--raw` shows them. A line this does not know is skipped too, since
// the log's lines change often.

export type RowLevel = 'turn' | 'good' | 'info' | 'warn' | 'bad' | 'call';

export type LogRow = { level: RowLevel; round?: number; nested: boolean; text: string };

const PREFIX = '[reika:debug] ';

// Below this a changed prefix costs a second or two even on a slow local engine.
const CACHE_LOSS_MIN_TOKENS = 2048;
// The engine re-read far more than the request changed: its own cache was gone. The estimate is a
// char proxy, so both a ratio and a floor.
const ENGINE_LOSS_RATIO = 2;
const ENGINE_LOSS_MIN_TOKENS = 4096;

type Fields = Record<string, string | undefined>;

function parseFields(text: string): Fields {
  const fields: Fields = {};
  for (const m of text.matchAll(/([\w.]+)[=≤](\S+)/g)) fields[m[1]!] ??= m[2]!;
  return fields;
}

function num(value: string | undefined): number | undefined {
  const n = Number.parseFloat(value ?? '');
  return Number.isFinite(n) ? n : undefined;
}

const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`;

const CACHE_LOSS_CAUSE: Record<string, string> = {
  'mid-history': 'earlier messages changed',
  'system-changed': 'the system prompt changed',
  'tools-changed': 'the tool list changed',
  shrunk: 'the history got shorter',
};

// What a turn carries from one round to the next. A subagent's turn runs inside its parent's.
type TurnState = {
  threshold?: number;
  // The last round something went wrong in: it gets no check mark.
  problemRound?: number;
  // A loop is logged every round it lasts, ahead of the `mode=` line, and nothing says it ended.
  loopSeen: boolean;
  shrunkBy?: string;
  // Reika changed what this round sends, so a full re-read is not the server's doing.
  prefixChanged: boolean;
  readingPaused: boolean;
  repeating: boolean;
};

const isProblem = (r: { level: RowLevel }): boolean => r.level === 'warn' || r.level === 'bad';

const freshTurn = (): TurnState => ({
  loopSeen: false,
  prefixChanged: false,
  readingPaused: false,
  repeating: false,
});

export function createLogReader(): { read: (line: string) => LogRow[] } {
  let turns = 0;
  let model: string | undefined;
  let turn = freshTurn();
  const parents: TurnState[] = [];

  function readRound(round: number, rest: string, f: Fields): Omit<LogRow, 'nested'>[] {
    const row = (level: RowLevel, text: string) => [{ level, round, text }];

    if (rest.startsWith('mode=')) {
      const rows: Omit<LogRow, 'nested'>[] = [];
      if (round === 0) {
        turn = freshTurn();
        if (parents.length === 0) turns++;
        const who = parents.length > 0 ? 'subagent' : `turn ${turns}`;
        const detail = [`${f.mode} mode`, parents.length === 0 ? model : undefined];
        rows.push({ level: 'turn', text: [who, ...detail].filter(Boolean).join(' · ') });
      }
      turn.threshold = num(f.threshold);
      if (!turn.loopSeen) {
        if (turn.readingPaused) rows.push(...row('info', 'reading is allowed again'));
        turn.readingPaused = false;
        turn.repeating = false;
      }
      turn.loopSeen = false;
      return rows;
    }

    if (rest.startsWith('sentEstimate=')) {
      const loss = engineLoss(round, f);
      if (loss.length > 0) turn.problemRound = round;
      return [...loss, ...row(...readReply(round, f))];
    }

    if (rest.startsWith('prefix-stable batch-age')) {
      const marked = num(f.marked) ?? 0;
      if (marked === 0) return [];
      turn.shrunkBy = 'old results were trimmed';
      return row('info', `context nearly full: trimmed ${plural(marked, 'old result')}`);
    }
    if (rest.startsWith('compaction removed=')) {
      const removed = num(f.removed) ?? 0;
      if (removed === 0) return [];
      turn.shrunkBy = 'the history was compacted';
      return row('warn', `compacted: ${plural(removed, 'older message')} folded into a recap`);
    }
    if (rest.startsWith('compaction-report')) {
      if (/no-note|failed/.test(rest)) return row('warn', 'no findings note before compacting');
      return [];
    }

    if (rest.startsWith('loop-active')) {
      const paused = f.withdrawn === 'true';
      const rows: Omit<LogRow, 'nested'>[] = [];
      if (paused && !turn.readingPaused) {
        rows.push(...row('bad', 'still going in circles: reading is paused for now'));
      } else if (!paused && !turn.repeating) {
        const what = f.reasoning === 'true' ? 'the same reasoning' : 'the same reads';
        rows.push(...row('warn', `repeating ${what}: told to stop`));
      }
      turn.readingPaused = paused;
      turn.repeating = true;
      turn.loopSeen = true;
      return rows;
    }
    if (rest.startsWith('refused ') && rest.includes('inspection withdrawn')) {
      const tool = rest.includes('(bash-grep)') ? 'a shell read' : rest.split(' ')[1];
      return row('warn', `refused ${tool}: reading is paused`);
    }
    if (rest.startsWith('agent-loop-stop')) return row('bad', 'turn stopped: stuck in a loop');
    if (rest.startsWith('edit-recovery-stuck')) {
      return row('bad', 'turn stopped: could not land an edit');
    }
    if (rest.startsWith('converge-retry')) {
      return row('warn', 'stuck: one last push before stopping the turn');
    }
    if (rest.startsWith('edit-recovery-grounding')) {
      return row('warn', `edit did not match ${f.file}: showed it the real lines`);
    }
    if (rest.startsWith('read-first bounce')) {
      return row('info', `edit held until it reads ${rest.split(' ')[2]}`);
    }

    if (rest.startsWith('empty-reply')) {
      return f.retry === 'true'
        ? row('warn', 'empty reply: asked it to continue')
        : row('bad', 'empty reply again: turn ended');
    }
    if (rest.startsWith('typecheck-gate') && f.action === 'retry') {
      return row('warn', 'its edits added type errors: sent back to fix them');
    }
    if (rest.startsWith('plan-gate') && f.action === 'retry') {
      return row('warn', 'finished with plan steps open: sent back');
    }
    if (rest.startsWith('plan-force-write')) {
      return row('warn', 'reasoning in circles: told to write the plan now');
    }
    if (rest.startsWith('subagent-force-report')) {
      return row('warn', `subagent used all ${f.cap} rounds: asked for its report`);
    }
    if (rest.startsWith('tool-notice') && rest.includes('sandbox refused')) {
      return row('warn', 'the sandbox refused a write');
    }
    return [];
  }

  function readReply(round: number, f: Fields): [RowLevel, string] {
    const sent = num(f['usage.promptTokens']);
    const context = sent ?? num(f.sentEstimate) ?? 0;
    const cached = num(f.cached);
    const prefillMs = num(f.prompt_ms);
    const completion = num(f.completion);
    const rate = formatTokensPerSecond(num(f.decode));
    const cut = f.finishReason === 'length';
    const parts = [
      sent && cached !== undefined
        ? `cache ${Math.floor((cached / sent) * 100)}% reused`
        : undefined,
      prefillMs !== undefined ? `${formatDurationMs(prefillMs)} prefill` : undefined,
      `context ${sent === undefined ? '~' : ''}${kFormat(context)}` +
        (turn.threshold ? ` of ${kFormat(turn.threshold)}` : ''),
      completion !== undefined
        ? `wrote ${kFormat(completion)}${rate ? ` at ${rate}` : ''}`
        : undefined,
      cut ? 'cut at the token limit' : undefined,
    ];
    return [
      cut ? 'warn' : turn.problemRound === round || turn.readingPaused ? 'info' : 'good',
      parts.filter(Boolean).join(' · '),
    ];
  }

  function engineLoss(round: number, f: Fields): Omit<LogRow, 'nested'>[] {
    const read = num(f.prompt_n);
    const expected = num(f.reprocessEst);
    if (read === undefined || expected === undefined) return [];
    if (read <= expected * ENGINE_LOSS_RATIO || read - expected <= ENGINE_LOSS_MIN_TOKENS) {
      return [];
    }
    const why = turn.prefixChanged
      ? 'it could not reuse the part before the change'
      : num(f.cached)
        ? 'it had lost part of its cache'
        : 'it had lost its cache';
    const text = `server re-read ${kFormat(read)} tokens, expected about ${kFormat(expected)}: ${why}`;
    return [{ level: 'warn', round, text }];
  }

  function readTopic(topic: string, rest: string, f: Fields): Omit<LogRow, 'nested'>[] {
    const round = num(f.round);
    const row = (level: RowLevel, text: string) => [{ level, round, text }];
    switch (topic) {
      case 'endpoint':
        if (f.model === model) return [];
        model = f.model;
        return [{ level: 'info', text: `model ${f.model} on ${f.host}` }];
      case 'prefix-cache': {
        if (f.phase) return [];
        const why = turn.shrunkBy ?? CACHE_LOSS_CAUSE[f.cause ?? ''];
        turn.shrunkBy = undefined;
        turn.prefixChanged = f.cause! in CACHE_LOSS_CAUSE;
        const tokens = num(f.reprocess) ?? 0;
        if (!turn.prefixChanged || tokens < CACHE_LOSS_MIN_TOKENS) return [];
        const seconds = num(f.est);
        const wait = seconds === undefined ? '' : `, about ${formatDurationMs(seconds * 1000)}`;
        return row('warn', `cache lost (${why}): re-reading ${kFormat(tokens)} tokens${wait}`);
      }
      case 'payload-cap': {
        const cut = num(f.truncated) ?? 0;
        if ((num(f.starved) ?? 0) > 0) return row('warn', 'no room left for a new result');
        if (cut === 0) return [];
        const chars = kFormat(num(f.omitted) ?? 0);
        return row('info', `${plural(cut, 'new result')} cut to fit (${chars} chars left out)`);
      }
      case 'reasoning-spin':
        return rest.startsWith('on') ? row('warn', 'thinking may be looping') : [];
      case 'verbatim-abort':
        return f.reason === 'ratio'
          ? row('bad', 'thinking cut: it was repeating itself')
          : row('warn', `thinking cut: too long (${kFormat(num(f.chars) ?? 0)} chars)`);
      case 'continuation':
        return f.continue === 'true' ? row('info', 'picked up from where it was cut') : [];
      case 'content-spin':
        return f.gate === 'cut' ? row('bad', 'reply cut: it was repeating itself') : [];
      case 'call-spin':
        return f.gate === 'cut'
          ? row('bad', `${f.tool ?? 'tool'} call cut: it was repeating itself`)
          : [];
      case 'typecheck-at-stop':
        return f.tone === 'warn' ? row('warn', 'type errors left when the turn stopped') : [];
      // A read is logged as its trace instead of a tool-call line; through bash, as the bare path.
      case 'read-trace': {
        const what = rest.replace(/^round=\d+ (?:[\w-]+=\S+ )*/, '');
        return row('call', f.via === 'bash' ? `Read ${what} (shell)` : what);
      }
      case 'tool-call':
        return row('call', rest.replace(/^round=\d+ \S+ /, ''));
      case 'unclassified': {
        const reason = /\(([\s\S]*?)\)?$/.exec(rest)?.[1] ?? 'no reason given';
        return row('bad', `request failed: ${reason}`);
      }
    }
    if (/^\S+ (unsupported|rejected) by backend/.test(`${topic} ${rest}`)) {
      return row('info', `server does not take ${topic}: retried without it`);
    }
    return [];
  }

  function read(line: string): LogRow[] {
    // A tool summary can hold newlines, so a line without the prefix continues the one before it.
    if (!line.startsWith(PREFIX)) return [];
    const body = line.slice(PREFIX.length);
    if (body === 'subagent start') {
      parents.push(turn);
      turn = freshTurn();
      return [];
    }
    if (body === 'subagent end') {
      turn = parents.pop() ?? turn;
      return [];
    }
    const fields = parseFields(body);
    const at = /^round=(\d+) (.*)$/s.exec(body);
    const space = body.indexOf(' ');
    const found = at
      ? readRound(Number(at[1]), at[2]!, fields)
      : readTopic(body.slice(0, space), body.slice(space + 1), fields);
    for (const r of found) if (isProblem(r)) turn.problemRound = r.round;
    // Subagents running side by side share round numbers, so their rounds cannot be told apart:
    // only what went wrong is worth a row.
    const kept = parents.length > 1 ? found.filter(isProblem) : found;
    return kept.map(r => ({ ...r, nested: parents.length > 0 }));
  }

  return { read };
}
