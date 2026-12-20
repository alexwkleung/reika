// Did a superseded entry in the dropped-output note lead to a redundant call (#1232)? Before #1232
// the note named an aged result even when a newer live result shared its summary (two reads of one
// file), which reads as "the copy you can see is gone". Each saved session is re-grown at its
// recorded window through the loop's own batchAgePayloads + compactHistory, and at every request we
// ask what the note would have listed and whether the calls answering that request repeated a
// result that was still live. The transcript's calls are fixed, so this is correlation over the
// shed timing the replay reconstructs, not the timing the session had.
//
// `listed` rows: requests whose note would have named a superseded entry for summary S, and how
// often the next calls re-ran S. `baseline` rows: requests where S was live and NOT named that way.
// The note only named calls from 2026-11-25 (80103d3); earlier sessions saw a generic note, so they
// are the control for the same rate.
//
//   pnpm exec tsx evals/droppednote-replay.ts [dir-or-file ...]
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  AGE_LOW_FRACTION,
  batchAgePayloads,
  compactHistory,
  compactThreshold,
  shouldCompact,
} from '../src/agent/compaction.js';
import {
  AGE_CALL_ARGS,
  droppedPayloadMessages,
  findFreshToolBlockStart,
  unsupersededDroppedMessages,
} from '../src/provider/toolcall.js';
import { estimateRequestTokens } from '../src/provider/tokens.js';
import { loadSession, modelHistoryFromScrollback } from '../src/store/sessions.js';
import type { Message } from '../src/types.js';

const MIN_GEN = 2048;
// Stand-in for the system prompt + tool definitions, which the transcript does not carry.
const SYSTEM = 'x'.repeat(14000);
const CALIBRATION = Number(process.env.REPLAY_CALIBRATION ?? 1.15);
const NAMED_FROM = '2026-11-25';

// Real call results only: a refusal (`read paused — …`) repeats its summary by design.
const REAL_RESULT = /^(Read |Ran: |Fetched |Found |Listed |Edited |Wrote )/;

type Tally = { requests: number; repeated: number };
type Stats = { listed: Tally; baseline: Tally; examples: string[] };

// Summaries of the tool results that answer the request built from `live`: the tool messages after
// the assistant message at `at`.
function answeringSummaries(all: Message[], at: number): string[] {
  const out: string[] = [];
  for (let k = at + 1; k < all.length && all[k].role === 'tool'; k++) {
    const m = all[k];
    if (m.role === 'tool') out.push(m.summary);
  }
  return out;
}

function replay(source: Message[], window: number, st: Stats, label: string): void {
  const all = source.map(m => {
    const c = { ...m } as Message;
    if (c.role === 'assistant') delete c.reasoningAged;
    if (c.role === 'tool') {
      delete c.aged;
      delete c.rendered;
    }
    return c;
  });
  const live: Message[] = [];
  const estimate = () =>
    CALIBRATION *
    estimateRequestTokens(SYSTEM, live, [], {
      contextWindow: window,
      minGenTokens: MIN_GEN,
      prefixStable: true,
    });
  const threshold = compactThreshold(window, MIN_GEN);
  const target = threshold * AGE_LOW_FRACTION;
  for (let i = 0; i < all.length; i++) {
    const m = all[i];
    if (m.role === 'assistant' && live.length > 0) {
      if (estimate() > threshold) {
        const res = batchAgePayloads(live, estimate, window, MIN_GEN, true, AGE_CALL_ARGS);
        const agedAbove = res.marked > 0 && estimate() > target;
        if (shouldCompact(estimate(), window, MIN_GEN) || agedAbove)
          compactHistory(live, window, 1, MIN_GEN);
      }
      const old = droppedPayloadMessages(live, true);
      const kept = new Set<Message>(unsupersededDroppedMessages(live, true));
      const superseded = new Set(
        old.filter(d => !kept.has(d)).map(d => (d.role === 'tool' ? d.summary : '')),
      );
      const liveSummaries = new Set(
        live
          .slice(0, findFreshToolBlockStart(live))
          .filter(x => x.role === 'tool' && x.payload && !x.aged)
          .map(x => (x.role === 'tool' ? x.summary : '')),
      );
      const next = new Set(answeringSummaries(all, i));
      for (const s of liveSummaries) {
        if (!REAL_RESULT.test(s)) continue;
        const t = superseded.has(s) ? st.listed : st.baseline;
        t.requests++;
        if (next.has(s)) {
          t.repeated++;
          if (superseded.has(s) && st.examples.length < 12)
            st.examples.push(`${label} msg=${i} ${s.slice(0, 70)}`);
        }
      }
    }
    live.push(m);
    if (m.role === 'assistant')
      for (const x of live)
        if (x.role === 'tool' && x.payload && !x.aged && x.rendered === undefined)
          x.rendered = `${x.summary}\n\n${x.payload}`;
  }
}

function sessionFiles(args: string[]): string[] {
  const roots = args.length ? args : [join(homedir(), '.config/reika/history')];
  const out: string[] = [];
  const walk = (p: string) => {
    const s = statSync(p);
    if (s.isDirectory()) for (const e of readdirSync(p)) walk(join(p, e));
    else if (p.endsWith('.jsonl')) out.push(p);
  };
  roots.forEach(walk);
  return out;
}

const fresh = (): Stats => ({
  listed: { requests: 0, repeated: 0 },
  baseline: { requests: 0, repeated: 0 },
  examples: [],
});

async function main() {
  const files = sessionFiles(process.argv.slice(2));
  const eras = { named: fresh(), generic: fresh() };
  const counted = { named: 0, generic: 0, noWindow: 0 };
  for (const f of files) {
    let loaded;
    try {
      loaded = await loadSession(f);
    } catch {
      continue;
    }
    let header: { savedAt?: string; usage?: { contextWindow?: number } };
    try {
      header = JSON.parse(readFileSync(f, 'utf8').split('\n', 1)[0]);
    } catch {
      continue;
    }
    const window = header?.usage?.contextWindow;
    if (!window) {
      counted.noWindow++;
      continue;
    }
    const era = (header.savedAt ?? '') >= NAMED_FROM ? 'named' : 'generic';
    counted[era]++;
    replay(modelHistoryFromScrollback(loaded.agent), window, eras[era], f.split('/').pop()!);
  }
  const rate = (t: Tally) =>
    `${t.repeated}/${t.requests} (${t.requests ? ((100 * t.repeated) / t.requests).toFixed(1) : '-'}%)`;
  console.log(
    `sessions: named-era=${counted.named} generic-era=${counted.generic} no-window=${counted.noWindow}`,
  );
  for (const [era, st] of Object.entries(eras)) {
    console.log(
      `${era}: re-ran a live result when the note named a superseded copy ${rate(st.listed)}; ` +
        `otherwise ${rate(st.baseline)}`,
    );
    for (const e of st.examples) console.log(`  ${e}`);
  }
}

void main();
