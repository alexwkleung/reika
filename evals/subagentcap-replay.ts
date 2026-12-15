// Prices a progress-extended subagent cap (#1137) on saved sessions, without a model. Every saved
// subagent that reached the cap is replayed through the loop's own ReadTrace and ReasoningTrace, and
// each candidate rule is asked, at the last working round, whether it would have granted more.
// A rule that says yes to nearly everything is a higher fixed cap under another name.
// Subagents that ran past the cap (the cap-20 arm) also show where each rule would have stopped.
//
//   pnpm exec tsx evals/subagentcap-replay.ts [--cap=10] [--step=3] [--ignore-fill] [--list] [dir-or-file ...]
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseBashFileRead, traceReadPath } from '../src/agent/bashread.js';
import { compactThreshold } from '../src/agent/compaction.js';
import { ReadTrace } from '../src/agent/readtrace.js';
import { ReasoningTrace } from '../src/agent/reasoningtrace.js';
import { isProgressing } from '../src/agent/subagentextend.js';
import { estimateRequestTokens } from '../src/provider/tokens.js';
import { loadSession } from '../src/store/sessions.js';
import type { Message } from '../src/types.js';

const argv = process.argv.slice(2);
const num = (name: string, d: number) =>
  Number(argv.find(a => a.startsWith(`--${name}=`))?.split('=')[1] ?? d);
const CAP = num('cap', 10);
const STEP = num('step', 3);
const LOOKBACK = 3;
// Judges the progress rule alone: at a small window the fold threshold decides nearly every case.
const IGNORE_FILL = argv.includes('--ignore-fill');
// Stand-in for the system prompt + tool definitions, which the transcript does not carry.
const SYSTEM = 'x'.repeat(14000);
const READ_RE = /^Read (\S+) lines (\d+)-(\d+) of \d+/;

type Round = {
  newLines: number;
  newFile: boolean;
  edited: boolean;
  searched: boolean;
  otherBash: boolean;
  newOutput: boolean;
  looping: boolean;
  fill?: number;
};
type Sub = { file: string; model: string; task: string; rounds: Round[]; edits: boolean };

const progressed = (r: Round) => r.newLines > 0 || r.edited;
const recent = (rs: Round[]) => rs.slice(-LOOKBACK);
const asProgress = (r: Round) => ({
  edited: r.edited,
  readNew: r.newLines > 0,
  newOutput: r.newOutput,
});
const RULES: Record<string, (done: Round[]) => boolean> = {
  'any of last 3': d => recent(d).some(progressed),
  '2 of last 3': d => recent(d).filter(progressed).length >= 2,
  'all of last 3': d => recent(d).every(progressed),
  'last round': d => progressed(d[d.length - 1]),
  'new file or edit, last 3': d => recent(d).some(r => r.newFile || r.edited),
  'edit, or 2 of 3 reading': d => isProgressing(d.map(asProgress)),
  // The shipped rule: new command output counts as reading for the first extension only.
  'same, output once': d =>
    isProgressing(d.map(asProgress)) ||
    (d.length === CAP - 1 && isProgressing(d.map(asProgress), true)),
  'same, output always': d => isProgressing(d.map(asProgress), true),
  'edit, last 3': d => recent(d).some(r => r.edited),
};
const grants = (rule: (d: Round[]) => boolean, done: Round[]) =>
  !done[done.length - 1].looping &&
  (IGNORE_FILL || (done[done.length - 1].fill ?? 0) < 1) &&
  rule(done);

function analyse(msgs: Message[], cwd: string, window: number | undefined): Round[] {
  const reads = new ReadTrace();
  const reasoning = new ReasoningTrace();
  const version = new Map<string, number>();
  const covered = new Map<string, Set<number>>();
  const calls = new Map<string, { name: string; args: Record<string, unknown> }>();
  const rounds: Round[] = [];
  const live: Message[] = [];
  const outputs = new Set<string>();
  let reasoningLoop = false;
  const close = () => {
    const r = rounds.at(-1);
    if (!r) return;
    r.looping = reasoningLoop || reads.loopingReads(rounds.length, 2, 3, 2).length > 0;
    if (window)
      r.fill =
        (1.15 *
          estimateRequestTokens(SYSTEM, live, [], {
            contextWindow: window,
            minGenTokens: 2048,
            prefixStable: true,
          })) /
        compactThreshold(window, 2048);
  };
  for (const m of msgs) {
    if (m.role === 'assistant') {
      close();
      const { sim, streak } = reasoning.record({ reasoning: m.reasoning, content: m.content }, 0.6);
      reasoningLoop = streak >= 2 || (streak >= 1 && sim >= 0.9);
      rounds.push({
        newLines: 0,
        newFile: false,
        edited: false,
        searched: false,
        otherBash: false,
        newOutput: false,
        looping: false,
      });
      for (const c of m.toolCalls ?? []) calls.set(c.id, { name: c.name, args: c.args });
    }
    live.push(m);
    const r = rounds.at(-1);
    if (m.role !== 'tool' || !r) continue;
    if (m.payload) m.rendered = `${m.summary}\n\n${m.payload}`;
    const call = calls.get(m.callId);
    if (/^(Edited|Wrote|Created)\b/.test(m.summary) || m.changes?.files.length) {
      r.edited = true;
      reads.noteProgress();
      const p = call?.args.path;
      const paths = typeof p === 'string' ? [p] : (m.changes?.files ?? []).map(f => f.path);
      for (const q of paths) {
        const key = traceReadPath(cwd, q);
        version.set(key, (version.get(key) ?? 0) + 1);
      }
      continue;
    }
    if (call?.name === 'grep' || call?.name === 'glob' || call?.name === 'list') r.searched = true;
    let read: { path: string; from: number; count: number; via: 'read' | 'bash' } | undefined;
    const hit = READ_RE.exec(m.summary);
    if (hit) read = { path: hit[1], from: +hit[2], count: +hit[3] - +hit[2] + 1, via: 'read' };
    else if (call?.name === 'bash') {
      const b = m.exitCode === 0 ? parseBashFileRead(String(call.args.command ?? '')) : undefined;
      if (b && 'from' in b.range)
        read = {
          path: b.path,
          from: b.range.from,
          count: b.range.count ?? (m.payload ?? '').split('\n').length,
          via: 'bash',
        };
      else {
        r.otherBash = true;
        const out = m.payload ?? '';
        if (m.exitCode === 0 && out.trim() && !out.startsWith('(no output)') && !outputs.has(out)) {
          outputs.add(out);
          r.newOutput = true;
        }
      }
    }
    if (!read) continue;
    const key = traceReadPath(cwd, read.path);
    reads.record(
      key,
      read.from,
      String(version.get(key) ?? 0),
      rounds.length - 1,
      read.count,
      read.via,
    );
    // Coverage survives an edit: re-reading a file after changing it is checking, not exploring.
    if (!covered.has(key)) {
      covered.set(key, new Set());
      r.newFile = true;
    }
    const seen = covered.get(key)!;
    for (let l = read.from; l < read.from + read.count; l++)
      if (!seen.has(l)) {
        seen.add(l);
        r.newLines++;
      }
  }
  close();
  return rounds;
}

function sessionFiles(args: string[]): string[] {
  const out: string[] = [];
  const walk = (p: string) => {
    if (statSync(p).isDirectory()) for (const e of readdirSync(p)) walk(join(p, e));
    else if (p.endsWith('.jsonl')) out.push(p);
  };
  (args.length ? args : [join(homedir(), '.config/reika/history')]).forEach(walk);
  return out;
}

async function main() {
  const subs: Sub[] = [];
  for (const file of sessionFiles(argv.filter(a => !a.startsWith('--')))) {
    let header: { cwd?: string; model?: string; usage?: { contextWindow?: number } };
    let msgs: Message[];
    try {
      header = JSON.parse(readFileSync(file, 'utf8').split('\n')[0]);
      msgs = (await loadSession(file)).agent;
    } catch {
      continue;
    }
    let open: Message[] | undefined;
    let task = '';
    for (const m of msgs) {
      const nested = 'nested' in m && m.nested;
      if (nested && m.role === 'user' && !m.harness) {
        open = [m];
        task = m.content;
      } else if (nested && open && m.role !== 'system') open.push(m);
      else if (!nested && open && m.role === 'tool') {
        if (/^Subagent .*completed/.test(m.summary)) {
          const rounds = analyse(open, header.cwd ?? '', header.usage?.contextWindow);
          subs.push({
            file,
            model: header.model ?? '?',
            task,
            rounds,
            edits: rounds.some(r => r.edited),
          });
        }
        open = undefined;
      }
    }
  }
  const capped = subs.filter(s => s.rounds.length >= CAP);
  console.log(`${subs.length} subagents, ${capped.length} reached round ${CAP}`);
  const groups = new Map<string, Sub[]>([['all', capped]]);
  for (const s of capped)
    for (const k of [s.edits ? 'edited' : 'explored only', s.model])
      groups.set(k, [...(groups.get(k) ?? []), s]);
  for (const [name, g] of groups) {
    // The cap's last round is the report, so the decision is made on the rounds before it.
    const at = g.map(s => s.rounds.slice(0, CAP - 1));
    const last = at.map(d => d[d.length - 1]);
    console.log(
      `\n${name}: n=${g.length} looping=${last.filter(r => r.looping).length} over-threshold=${last.filter(r => (r.fill ?? 0) >= 1).length}`,
    );
    for (const [rule, f] of Object.entries(RULES)) {
      const n = at.filter(d => grants(f, d)).length;
      console.log(
        `  ${rule.padEnd(26)} extends ${String(n).padStart(3)} (${Math.round((100 * n) / g.length)}%)`,
      );
    }
  }
  const long = subs.filter(s => s.rounds.length >= CAP + STEP + 1);
  console.log(
    `\n${long.length} ran past ${CAP + STEP}: rounds used, then the cap each rule would have ended on`,
  );
  for (const s of long) {
    const ends = Object.entries(RULES).map(([rule, f]) => {
      let cap = CAP;
      while (cap < 2 * CAP && cap <= s.rounds.length && grants(f, s.rounds.slice(0, cap - 1)))
        cap = Math.min(cap + STEP, 2 * CAP);
      return `${rule}=${cap}`;
    });
    console.log(
      `  ${s.model} ${s.edits ? 'edit' : 'explore'} ran=${s.rounds.length}  ${ends.join('  ')}`,
    );
  }
  if (argv.includes('--list'))
    for (const s of capped)
      console.log(
        `${s.rounds.map(r => (r.looping ? 'L' : '') + (r.edited ? 'E' : r.newFile ? 'F' : r.newLines ? 'n' : r.searched ? 's' : r.otherBash ? 'b' : '.')).join(' ')}` +
          ` | fill=${s.rounds[CAP - 2].fill?.toFixed(2) ?? '?'} ${s.model} | ${s.task.slice(0, 90).replace(/\n/g, ' ')}`,
      );
}

void main();
