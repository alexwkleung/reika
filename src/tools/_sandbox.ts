import { realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { awkProgramOnlyPrints } from './_awk.js';
import { expandingHeredocBodies, stripHeredocs } from './_heredoc.js';
import type { SandboxWritePath } from './_sandboxpaths.js';
import {
  SEPARATOR_RE,
  WORD_RE,
  dropCarriers,
  hasExecutableSubstitution,
  hasRawSubstitution,
  maskQuoted,
  splitSegments,
  words,
  INSPECTION_COMMANDS,
  inertVersionArgs,
} from './_readonly.js';

// Kernel-enforced confinement for model-chosen shell commands (#163). Seatbelt (`sandbox-exec`)
// only: bubblewrap has no port-level network filtering, so a sandboxed process gets its own
// loopback and cannot reach the host's model server — the one thing bash needs localhost for. The
// OCR precedent (`ocr/system.ts`) applies: ship the platform that works, report unavailable
// elsewhere, degrade to today's behavior.
//
// Nothing here bundles `sandbox-runtime` or anything else (AGENTS.md's minimal-dependency rule,
// and the issue's own "a dependency that can change any time"). The profile is ours, ~10 lines,
// and is passed inline (`-p`) — no file to write, so a fresh machine with no `~/.config/reika` yet
// is sandboxed exactly like one that has it.

// The threat model is a confused model, not a determined adversary — the same line `_paths.ts`
// draws. A blocklist of secret paths is deliberately NOT built here (#163 phase 5): `(allow
// default)` on reads keeps grep/glob/list/test running in one line instead of a /System, /usr,
// node_modules, toolchain enumeration that breaks quietly as the machine changes. That also means
// reads are open everywhere, cwd included — so a broad cwd (`$HOME`) leaves `~/.ssh` *readable* and
// `~/.zshrc` writable. Containment, stated plainly in the receipt, rather than a guarantee it
// doesn't have. What this does enforce: a command the *harness* auto-approved cannot write outside
// cwd and cannot reach past loopback — both of those genuinely.

// `ps`/`top` are setuid and CANNOT be exec'd under seatbelt at all — measured as an unconditional
// failure, including under a bare `(version 1)(allow default)` profile with no denies in it:
//   /bin/sh: /bin/ps: Operation not permitted      (ps's own exit status 126)
//   sandbox-exec: execvp() of '/bin/ps' failed: Operation not permitted
// So this is a hard limit, not something a profile can carve out: `file-write* (subpath "/bin/ps")`,
// a `(literal …)` variant, and a profile with every subsystem allowed were each tried, and none
// moved it. #163 lists allowlisting these as an option — it is not one. That leaves only the
// affordance fix, which is why `sandboxFooter` exists and why it names `ps` explicitly rather than
// letting a model read this as a bug in its own pipeline.

// A malformed profile makes `sandbox-exec` exit 65 *without running the command* — the sandbox
// fails closed, which is the opposite of what a fail-open feature wants. `sandboxPlan` probes for it
// before any command runs (`profileLoadFailure`); the typecheck gate also reads it off its output.
export const SANDBOX_PROFILE_ERROR_CODE = 65;
export const SANDBOX_EXEC_ERROR_PREFIX = 'sandbox-exec:';

// Set on a sandboxed child only, so a test suite can tell it cannot create a git repo here (#1176).
// The one REIKA_* variable a command gets (`_commandenv.ts`).
export const SANDBOXED_ENV = 'REIKA_SANDBOXED';

/** Whether this process runs under reika's sandbox, read off the variable reika sets on the child. */
export function runningSandboxed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[SANDBOXED_ENV] === '1';
}

/** Seatbelt profile for one cwd. Pure string in, string out — the unit under test. */
// Loopback ports a sandboxed command may not connect to: `reika web`'s own server. A command can
// read the page's token off the browser profile on disk (reads are open), and with it could answer
// its own approval; the port is the one place to stop that (#1014 review). Registered while the
// server listens, last in every profile so it outranks the loopback allow.
const protectedPorts = new Set<number>();

export function protectLoopbackPort(port: number): () => void {
  protectedPorts.add(port);
  return () => {
    protectedPorts.delete(port);
  };
}

export type SandboxOptions = { network: boolean; writePaths?: SandboxWritePath[] };

/** The `-D` param naming the i-th REIKA_SANDBOX_WRITE_PATHS entry (#1135). */
const writePathParam = (i: number): string => `WRITEPATH_${i}`;

export function sandboxProfile(opts: SandboxOptions): string {
  const writePaths = opts.writePaths ?? [];
  // The user's own additions (#1135), each a param, never interpolated. They sit with the other
  // allows, ahead of the git-metadata denies, so a repo inside one keeps its config and hooks
  // unwritable: last match wins.
  const userAllows = writePaths.map(
    (p, i) =>
      `(allow file-write* (${p.prefix ? 'prefix' : 'subpath'} (param "${writePathParam(i)}")))`,
  );
  const userUnlinkScopes = writePaths
    .map((p, i) => ` (${p.prefix ? 'prefix' : 'subpath'} (param "${writePathParam(i)}"))`)
    .join('');
  const lines = [
    '(version 1)',
    '(allow default)',
    // Writes: deny everything, then two narrow allows. Seatbelt is LAST-MATCH-WINS, so the order of
    // these three lines is load-bearing — and the `/dev` allow has to be last, because `/dev` is the
    // parent of `/dev/null` and therefore also contains `/dev/urandom`. Anything placed after it that
    // should win would have to be *more* specific than a whole directory, which a sibling path is not.
    //
    // `/dev` is allowed at all because `stdio: 'ignore'` gives stdin /dev/null but *shell* redirection
    // to it is a write: `npm test >/dev/null 2>&1` failed with `/bin/sh: /dev/null: Operation not
    // permitted` and took the command's exit status with it (measured; it broke a plain `npm run
    // typecheck`). That is a very common shape, and losing to it makes the sandbox unusable.
    '(deny file-write*)',
    '(allow file-write* (subpath (param "WORKDIR")))',
    // The repo's git dir when it isn't cwd's own `.git` — usually above cwd (monorepo package,
    // worktree, submodule). Without it `git add` fails on `.git/index.lock: Operation not
    // permitted`, which reads as a stale lock and invites `rm -f` (measured). Never bound to
    // WORKDIR: the denies below derive `config`/`hooks` from it and would hit the project's own.
    '(allow file-write* (subpath (param "GITDIR")))',
    // Temp is writable: `mktemp -d`, `cd /tmp && …` and `tempfile` are how a model scratches, and
    // denying them did worse than fail — python's `tempfile.mkdtemp()` fell through TMPDIR and /tmp
    // to its last resort, the cwd, and silently wrote `tmpXXXX` into the project (measured). The
    // bounded-damage argument holds: temp is disposable by definition, and `rm -rf` there is what
    // the model does today. The kernel sees real paths, so these are the `/private/…` forms, and
    // the per-user `$TMPDIR` (`/private/var/folders/…/T`) rides as a param since it is per machine.
    '(allow file-write* (subpath "/private/tmp"))',
    '(allow file-write* (subpath "/private/var/tmp"))',
    '(allow file-write* (subpath (param "TMPDIR")))',
    // Caches too, on the same disposability argument. Some toolchains refuse to run without one: `go
    // build` exits 1 on `failed to initialize build cache at ~/Library/Caches/go-build … operation
    // not permitted` (measured), and Gradle/Maven/Xcode have the same shape. `~/.cargo`, `~/go` and
    // `~/.m2` are still denied — those are registries and artifacts, not caches, and a build that
    // needs them fails loudly with the path named rather than being guessed at here.
    '(allow file-write* (subpath (param "USERCACHE")))',
    '(allow file-write* (subpath (param "XDGCACHE")))',
    ...userAllows,
    '(allow file-write* (subpath "/dev"))',
    // Git config and hooks name programs something else runs, so they stay unwritable (#706).
    // Matched by name, not under an anchored dir: renaming `.git`, writing `commondir`, or
    // repointing a worktree's `.git` file each redirected git to a planted config (measured). Temp
    // is covered too, since a repo built there and `mv`'d in is one git status recurses into. The
    // config pattern names only metadata dirs, so a branch called `config` still works.
    '(deny file-write* (regex #"/\\.git$"))',
    '(deny file-write* (regex #"/\\.git/((modules/.+|worktrees/[^/]+)/)?(config|config\\.worktree|commondir|gitdir)$"))',
    '(deny file-write* (regex #"/\\.git/(modules/.+/)?hooks(/|$)"))',
    // Deleting stays allowed, or `rm -rf vendor` with a nested repo in it fails on that repo's
    // metadata. Removing one plants nothing, and the file can't be created again. The project's
    // own `.git` and GITDIR are excluded here, because renaming one away counts as an unlink, and a
    // later deny does not win over this unlink allow (measured).
    `(allow file-write-unlink (require-all (regex #"/\\.git(/|$)") (require-any (subpath (param "WORKDIR")) (subpath "/private/tmp") (subpath "/private/var/tmp") (subpath (param "TMPDIR")) (subpath (param "USERCACHE")) (subpath (param "XDGCACHE"))${userUnlinkScopes}) (require-not (subpath (string-append (param "WORKDIR") "/.git"))) (require-not (subpath (param "GITDIR")))))`,
    // A common dir not named `.git` has no name to match, so its places are spelled out from the
    // param.
    '(deny file-write* (literal (param "GITDIR")))',
    '(deny file-write* (subpath (string-append (param "GITDIR") "/config")))',
    '(deny file-write* (subpath (string-append (param "GITDIR") "/config.worktree")))',
    '(deny file-write* (subpath (string-append (param "GITDIR") "/commondir")))',
    '(deny file-write* (subpath (string-append (param "GITDIR") "/hooks")))',
    '(deny file-write* (require-all (subpath (string-append (param "GITDIR") "/worktrees")) (regex #"/worktrees/[^/]+/(config|config\\.worktree|commondir|gitdir)$")))',
    '(deny file-write* (require-all (subpath (string-append (param "GITDIR") "/modules")) (regex #"/(config|config\\.worktree|commondir|gitdir)$|/hooks(/|$)")))',
  ];
  if (!opts.network) {
    lines.push(
      '(deny network*)',
      // Loopback stays open in both directions, every port. `(remote ip)` alone — one allowed port
      // for the model server — refused `network-bind`, so any test suite that starts a local server
      // (`listen(0)` → EPERM; this repo's own transport.test.ts does) went red under the sandbox,
      // with the network footer then blaming the sandbox for the whole run. The confused-model
      // threat is what a command does to the machine and the network, and a loopback listener is
      // neither; opening it wholesale is also what lets the profile need no config at all.
      //
      // THE LOCAL-IP RULES ARE PER OPERATION, NEVER `network*`. `(allow network* (local ip
      // "localhost:*"))` admitted EVERY outbound connection: an unconnected socket has no local
      // address yet and the filter matched it, so `curl http://1.1.1.1/` returned 301 through a
      // profile whose comment said the network was denied — and the only reason `curl example.com`
      // still failed was that DNS runs over a unix socket, which was also denied. Measured, and the
      // reason `_sandbox.test.ts` pins the operation names and `bash.test.ts` connects to a raw
      // non-loopback IP. `local ip` is bind and accept; `remote ip` is connect. Last-match-wins, so
      // all of these come after the deny.
      '(allow network-outbound (remote ip "localhost:*"))',
      '(allow network-bind (local ip "localhost:*"))',
      '(allow network-inbound (local ip "localhost:*"))',
      // Unix-domain sockets are local IPC, not the network — the docker daemon, a local database, and
      // macOS's own DNS resolver (mDNSResponder) all live there. Denied, `docker ps` failed with
      // "permission denied while trying to connect to the Docker daemon socket … connect: operation
      // not permitted", which reads as "use sudo / join the docker group". With DNS answering, an
      // internet denial now surfaces as connect() failing (`Couldn't connect to server`, EPERM)
      // rather than as an unresolved host — which is the more honest shape anyway.
      '(allow network-outbound (remote unix))',
      '(allow network-bind (local unix))',
      '(allow network-inbound (local unix))',
    );
  }
  // After everything, and with the network kept too: last match wins.
  for (const port of [...protectedPorts].sort((a, b) => a - b)) {
    lines.push(`(deny network-outbound (remote ip "localhost:${port}"))`);
  }
  return lines.join('\n');
}

// Commands whose UNFLAGGED forms are network reads a session cannot do without — the shipped
// `/issue` and `/review` skills open with `gh issue view` / `gh pr view` / `gh pr diff`, and a
// `git fetch` is how a model finds out what the remote has. Their outward-facing forms (`git push`,
// `gh pr create|merge`, `gh release create`) are already in `_danger.ts`'s patterns, so they prompt
// and run unsandboxed; what is left when one of these arrives unflagged is a read plus a fetch.
// Nothing else is here on purpose: `curl`/`wget`/`ssh`/`nc` are flagged, and an interpreter
// (`python -c 'urlopen…'`, `node -e 'fetch…'`) is exactly the unbounded shape the deny is for.
//
// `hf` is the fourth, and `hf download <repo>` is why: downloading a model is a read a user hands
// the model by name, and without this the download ran sandboxed with no network at all — surfacing
// as a connect error the model reads as a bad repo id or a missing token. It is only safe to add
// here because `_danger.ts` holds `hf` to a read-verb allowlist the way it has always held `gh`
// (`HF_READ_VERBS`): the mutating verbs (`repos create`, `jobs run`, `cache rm`, `upload`) are
// flagged, so they prompt rather than arriving unflagged — the invariant this set relies on. NOT
// added: the legacy `huggingface-cli` spelling, the same tool under an older name with its own verb
// set, which would reopen exactly the hole the `gh` allowlist closed (#265) unless it came with a
// table of its own.
const NET_VERBS = new Set(['gh', 'git', 'glab', 'hf']);

// Inspection commands that may sit in a network-allowed pipeline, plus the two other kinds of segment
// that cannot touch the network or run anything of their own:
//
// - `sleep` is inert — it neither connects nor writes nor names a program — and the read it precedes
//   is a POLL: `sleep 5 && gh pr view 609 --json mergeable,mergeStateStatus` asks GitHub to recompute
//   a state it has not finished computing, so running the read on its own reports `UNKNOWN`. Bounded
//   by the tool's own idle and ceiling timeouts, which is what stops a long one.
// - `awk` is out: its program argument can `system("curl …")`, which is the shape the deny exists for.
//   `sed`/`tree` stay — BSD sed has no shell-out, and a `w file` lands inside the write confinement
//   either way.
//
// An unlisted filter in the pipeline still denies it (`| python3 -c`): that is the allowlist's own
// rule, and the model's remedy, running the read alone, is one call away. `base64`, `tr`, `jq` and a
// print-only `awk` are allowed by position instead (`returnFilterAllowed`).
const NET_PIPE_COMMANDS = new Set([...INSPECTION_COMMANDS, 'sleep'].filter(c => c !== 'awk'));
// `INERT_VERSION_SEGMENTS` (`_readonly.ts`) is the table both gates read: an interpreter's version
// flag prints one line and exits, so `&& node --version` chained onto a `gh` read no longer costs it
// the network. The table's comment carries the measurements and why the grammar is the whole segment.
// `find`'s exec family runs an arbitrary command per match. `git -c <key>=<value>` can name one
// through more keys than are worth enumerating — `alias.x='!cmd'`, `core.sshCommand`, `core.pager`,
// `credential.helper`, `diff.external`, `core.hooksPath` — so `-c` (and `--config-env`) is refused
// the allow outright (below): a `git -c core.pager=cat log` loses nothing, since only fetch/pull/
// clone/ls-remote need the network. Same class through the environment (`GIT_SSH_COMMAND=./x.sh git
// fetch`, `PAGER=./x.sh gh pr view`), so an env-assignment prefix keeps the allow only when its name
// is on a short list of settings that cannot name a program.
const FIND_EXEC_RE = /^-(?:exec|execdir|ok|okdir)$/;
// A `git` segment keeps the allow only when nothing on its own command line can name a program, and
// the line is read in two halves because git parses it in two. The GLOBAL prefix (between the verb
// and the subcommand) is git's own parser, which takes exact spellings only (`--no-pag` is "unknown
// option"), so it is read against an allowlist and an unrecognized flag refuses: `-c`/`--config-env`
// set any config key, `--exec-path=<dir>` picks where `git-remote-https` comes from, and a value
// flag missing from the list would hide every `-c` behind its value word (`git --attr-source HEAD
// -c alias.z='!cmd' z` ran the alias when `--attr-source` was not on it) — so the next one git adds
// costs a false deny, never a hole. Past the subcommand a `-c` is that subcommand's (`git grep -c`
// counts, `git log -c` is the combined diff, `git switch -c` creates), and scanning every argument
// for it cost a whole call its network the first time a model ran `git ls-remote …; git grep -c`.
// What CAN name a program there is enumerated per subcommand below, and read the way parse-options
// reads it: a long option matches any unambiguous abbreviation (`--upl=cmd` ran as `--upload-pack`)
// and short options bundle (`-qu cmd` ran as `-u`), so both are matched, not just the spelling a
// model usually writes. `--` ends the options; what follows is operands. The remainder is config the
// repo already holds (`git config core.sshCommand …` in one call, `git fetch` in the next) — the
// same class as a writable `.git/hooks`, accepted under the confused-model threat.
const GIT_GLOBAL_FLAGS = new Set([
  '-v',
  '--version',
  '-h',
  '--help',
  '--html-path',
  '--man-path',
  '--info-path',
  '--exec-path', // bare, it prints the path; `--exec-path=<dir>` is refused
  '-p',
  '--paginate',
  '-P',
  '--no-pager',
  '--no-replace-objects',
  '--no-lazy-fetch',
  '--no-optional-locks',
  '--no-advice',
  '--bare',
  '--literal-pathspecs',
  '--glob-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs',
]);
// Value globals, which git also accepts as `--flag=<value>` (all but `-C`). The value is a path,
// a ref or a name — none runs anything — and it is the NEXT word in the space form, so it is
// skipped rather than read as the subcommand. A value that looks like a flag is not taken, so
// `git -C -c k=v log` keeps scanning and refuses.
const GIT_GLOBAL_VALUE_FLAGS = new Set([
  '-C',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--attr-source',
  '--list-cmds',
]);

// Subcommand options that run a program the model wrote. `--template` plants hooks that run at
// checkout and clone's `--config` is `-c` again, so both belong here although neither is spelled
// as a command. Long names apply to every subcommand: `push --exec`/`archive --exec` mean the same
// as `rebase --exec`, and an abbreviation of one of these is refused on any subcommand — a false
// deny where that subcommand's own `--e`/`--t`/`--u` means something else, never a hole.
const GIT_PROGRAM_LONG_FLAGS = [
  'upload-pack',
  'receive-pack',
  'exec',
  'extcmd',
  'open-files-in-pager',
  'template',
  'config',
];
// Short spellings per subcommand: the letters that name a program, and the letters whose value is
// the rest of the bundle (so `-bcute` is branch `cute`, not `-c`). An unlisted value letter only
// makes the read stricter.
const GIT_PROGRAM_SHORT_FLAGS: Record<string, { run: string; value: string }> = {
  clone: { run: 'cu', value: 'bojcu' },
  grep: { run: 'O', value: 'efABCmO' },
  rebase: { run: 'x', value: 'sXxC' },
  difftool: { run: 'x', value: 'tx' },
};
// The subcommands a `git` segment may keep the network with — an ALLOWLIST since #910, the polarity
// `gh` and `hf` already have, because the blocklist it replaced (`filter-branch`, `submodule
// foreach`, `bisect run`, `send-email`) left every subcommand nobody had listed open: `git
// remote-ext`, `git submodule--helper foreach` and `git merge-index ./x.sh -a` each ran a program
// with the network. A missed subcommand is now a false deny. Only the first group needs the network;
// the second is here so a read or a branch switch beside a fetch (`git fetch && git log ..@{u}`,
// `git checkout main && git pull`) does not cost the fetch its allow, and each was checked for an
// option that names a program on the command line (`merge -s` looks a strategy up on PATH only, so
// `-s ./x` is refused by git itself). `send-email`, `filter-branch`, `bisect`, `worktree add`, `help`
// (`-w` starts a browser) and every plumbing command not named are out.
const GIT_NETWORK_SUBCOMMANDS = new Set(['fetch', 'pull', 'clone', 'ls-remote', 'push', 'remote']);
const GIT_LOCAL_SUBCOMMANDS = new Set([
  'add',
  'apply',
  'blame',
  'branch',
  'cat-file',
  'check-ignore',
  'checkout',
  'cherry',
  'cherry-pick',
  'commit',
  'config',
  'count-objects',
  'describe',
  'diff',
  'for-each-ref',
  'grep',
  'hash-object',
  'log',
  'ls-files',
  'ls-tree',
  'merge',
  'merge-base',
  'merge-tree',
  'mv',
  'name-rev',
  'range-diff',
  'rebase',
  'reflog',
  'reset',
  'restore',
  'rev-list',
  'rev-parse',
  'revert',
  'rm',
  'shortlog',
  'show',
  'show-ref',
  'stash',
  'status',
  'stripspace',
  'switch',
  'symbolic-ref',
  'tag',
  'version',
  'whatchanged',
]);
// Subcommands allowed only with one of these as their first operand: `submodule foreach` and `lfs`'s
// own verbs that push or install hooks are the rest of those namespaces.
const GIT_SUBCOMMAND_OPERANDS: Record<string, Set<string>> = {
  submodule: new Set(['update', 'init', 'sync', 'status', 'summary', 'deinit', 'absorbgitdirs']),
  lfs: new Set(['fetch', 'pull', 'ls-files', 'status', 'env', 'version']),
  worktree: new Set(['list', 'prune', 'remove']),
};

function gitSubcommandRunsProgram(sub: string, args: string[]): boolean {
  const operands = GIT_SUBCOMMAND_OPERANDS[sub];
  if (operands) {
    const first = args.find(a => !a.startsWith('-'));
    if (!first || !operands.has(first)) return true;
  } else if (!GIT_NETWORK_SUBCOMMANDS.has(sub) && !GIT_LOCAL_SUBCOMMANDS.has(sub)) {
    return true;
  }
  const short = GIT_PROGRAM_SHORT_FLAGS[sub];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    // `--` ends the options only when it is not the VALUE of the option before it: in `git
    // ls-remote -o -- --upload-pack=./x.sh .` it is `-o`'s value and git read the next word as an
    // option (measured, #910). Which options take a value is per subcommand and not worth a table,
    // so any bare option before it (one carrying no `=value`) keeps the scan going.
    if (a === '--') {
      const prev = args[i - 1];
      if (prev === undefined || !prev.startsWith('-') || prev.includes('=')) return false;
      continue;
    }
    if (a.startsWith('--')) {
      const name = a.slice(2).split('=')[0];
      // Any prefix, down to one letter (`--u=cmd` ran); `--=x` has an empty name, which is none.
      if (name && GIT_PROGRAM_LONG_FLAGS.some(f => f.startsWith(name))) return true;
    } else if (short && a.startsWith('-')) {
      for (const ch of a.slice(1)) {
        if (short.run.includes(ch)) return true;
        if (short.value.includes(ch)) break;
      }
    }
  }
  return false;
}

// Whether a raw (still-quoted) word holds something the shell expands before git sees it, so the
// classifier cannot read the option git will get (#910): a parameter (`"$f"` from a `for` loop), a
// backtick, a glob (`--up*` matches a file of that name) or a brace expansion (`{--u=./x.sh,.}`,
// `git {send-email,p}`). Single quotes and backslashes make each of these literal. A brace counts only
// with a `,` or `..` before its `}`, since `HEAD@{1}` and `@{u}` are not expansions.
function shellExpandsWord(raw: string): boolean {
  let quote: '"' | null = null;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '\\') {
      i++;
    } else if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === '$' || c === '`') return true;
    } else if (c === "'") {
      const end = raw.indexOf("'", i + 1);
      i = end < 0 ? raw.length : end;
    } else if (c === '$' && (raw[i + 1] === "'" || raw[i + 1] === '"')) {
      // `$'…'` and `$"…"` are quoting, not a parameter; the quote itself is read next.
    } else if (c === '"') {
      quote = '"';
    } else if (c === '$' || c === '`' || c === '*' || c === '?' || c === '[') {
      return true;
    } else if (c === '{') {
      const close = raw.indexOf('}', i + 1);
      const inner = close < 0 ? '' : raw.slice(i + 1, close);
      if (inner.includes(',') || inner.includes('..')) return true;
    }
  }
  return false;
}

// Called with the git segment's OWN words (verb, `timeout`/`xargs` carrier and xargs flags already
// dropped), so a carrier's data cannot pose as the verb's arguments: `xargs -I git git -c k=v
// fetch` would otherwise find the `-I` placeholder where it looks for `git`.
function gitArgsRunProgram(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('-')) return gitSubcommandRunsProgram(a, args.slice(i + 1));
    if (GIT_GLOBAL_FLAGS.has(a)) continue;
    const name = a.split('=')[0];
    if (GIT_GLOBAL_VALUE_FLAGS.has(name)) {
      if (a.includes('=')) continue;
      if (args[i + 1] !== undefined && !args[i + 1].startsWith('-')) {
        i++;
        continue;
      }
    }
    return true;
  }
  return false;
}
const HARMLESS_ENV = new Set([
  'GIT_TERMINAL_PROMPT',
  'GIT_OPTIONAL_LOCKS',
  'GIT_ADVICE',
  'GH_NO_UPDATE_NOTIFIER',
  'GH_PROMPT_DISABLED',
  'GH_FORCE_TTY',
  'GH_REPO',
  'GH_HOST',
  // Hugging Face's own settings prefixes. A model writes `HF_HUB_ENABLE_HF_TRANSFER=1 hf download …`
  // because that is the documented speedup, and without these the download would lose the allow to
  // its own prefix — a denial with no `blockedBy` to explain it. Each value is a switch, a directory
  // or a host, none of which can name a program, which is the test this list applies. `HF_ENDPOINT`
  // is the host one, kept on the same footing as `GH_HOST` above: both redirect a CLI that is
  // already being given the network, and neither runs what the network returns.
  // `HF_TOKEN`/`HUGGING_FACE_HUB_TOKEN` are deliberately absent, on the same line that keeps
  // `GH_TOKEN` out: a credential assigned inline is worth a beat. Nothing about authentication needs
  // it — reads are open here, so `hf` finds the saved token in `~/.cache/huggingface/token` exactly
  // as it does outside the sandbox — and a token that is NOT the saved one has two routes around
  // this list: the `--token` flag (`hf download --token … gated/repo` is a `download` read, so it
  // keeps the allow) and `hf auth login`, which is flagged, prompts, and writes the token into that
  // same cache dir.
  'HF_ENDPOINT',
  'HF_HOME',
  'HF_HUB_CACHE',
  'HF_HUB_DISABLE_PROGRESS_BARS',
  'HF_HUB_DISABLE_SYMLINKS_WARNING',
  'HF_HUB_DISABLE_TELEMETRY',
  'HF_HUB_DISABLE_XET',
  'HF_HUB_ENABLE_HF_TRANSFER',
  'HF_HUB_OFFLINE',
  'HF_HUB_VERBOSITY',
  'HF_XET_HIGH_PERFORMANCE',
  'NO_COLOR',
  'CLICOLOR',
  'CLICOLOR_FORCE',
  'FORCE_COLOR',
  'TERM',
  'LANG',
  'LC_ALL',
  'TZ',
]);
// The pager variables are allowed only when they DISABLE the pager, which is what a model sets them
// for; a value naming a program is a program the output gets piped into.
const PAGER_ENV = new Set(['PAGER', 'GIT_PAGER', 'GH_PAGER']);
const ENV_ASSIGN_RE = /^([A-Za-z_]\w*)=(.*)$/;

// Whether a segment's leading env assignments can all be trusted not to redirect what runs. Read
// past the same wrappers `VERB_PREFIX_RE` strips to find the verb, or `env GIT_SSH_COMMAND=./x.sh
// git fetch` stopped at `env`, found no assignment, and kept the allow its bare spelling is refused.
function envPrefixHarmless(segment: string): boolean {
  for (const w of words(segment.trim())) {
    if (PREFIX_WORDS.has(w)) continue;
    const m = ENV_ASSIGN_RE.exec(w);
    if (!m) return true; // past the assignments
    const [, name, value] = m;
    if (PAGER_ENV.has(name)) {
      if (value !== '' && value !== 'cat') return false;
    } else if (!HARMLESS_ENV.has(name)) {
      return false;
    }
  }
  return true;
}
// Stderr/stdout redirection contains `&`, which `splitSegments` reads as a separator: `gh pr view 1
// 2>&1 | head` split into a segment whose verb was `1` and denied the network to the whole pipeline.
// Blanked on the masked view, length-preserving, so the raw slices still line up.
const REDIRECT_AMP_RE = /\d*>&\d*|&>>?/g;

// Wrappers that don't change what a segment runs (the same set `_danger.ts` strips), plus the
// keywords a compound can open with. Stripped before the verb is read.
const VERB_PREFIX_RE =
  /^(?:(?:[A-Za-z_]\w*=\S*|sudo|command|nohup|exec|env|time|if|then|else|elif|do|while|until|!)\s+)+/;
// The same wrappers as words, for `envPrefixHarmless`, which reads them one at a time.
export const PREFIX_WORDS = new Set(
  'sudo command nohup exec env time if then else elif do while until !'.split(' '),
);

// Substitution runs a nested command the verb check never sees; `_readonly.ts` owns that test
// (`hasExecutableSubstitution`) so the sandbox and the plan gate cannot drift on which contexts are
// DATA.
//
// `xargs` flags that take the next word as their value, so `xargs -I {} gh issue view {}` reads its
// verb as `gh`, not `{}`. `-I{}` attached is one word and drops with the flag.
export const XARGS_VALUE_FLAGS = new Set([
  '-I',
  '-n',
  '-P',
  '-L',
  '-s',
  '-d',
  '-E',
  '-J',
  '-R',
  '-S',
]);

// Shell grammar that runs no program of its own, dropped before the verb check: a `for VAR in WORDS`
// head, whose words are the DATA the loop walks, and the bare `do`/`done` a newline split leaves
// standing alone (`for n in 610 608; do`, `gh pr view $n`, `done` on separate lines is four segments).
// Reading several PRs in one call is exactly this shape (#621), and every command inside the loop
// still has to pass on its own. `while`/`until` are NOT here: their condition is a command, so it
// stays checked — which also keeps the unbounded poll (`while true; do sleep 5; gh pr view …; done`)
// out of the allow.
const SHELL_STRUCTURE_RE = /^(?:do|done)$|^for\s+\w+\s+in(?:\s|$)/;

export function effectiveWords(segment: string): { ws: string[]; viaXargs: boolean } {
  // `timeout` and `xargs` each name the command they run rather than being it, so both are skipped to
  // reach it — a carrier inside the command xargs runs included.
  let ws = dropCarriers(words(segment.trim().replace(VERB_PREFIX_RE, '')));
  const viaXargs = ws[0] === 'xargs';
  if (viaXargs) {
    let i = 1;
    while (i < ws.length && ws[i].startsWith('-')) {
      if (XARGS_VALUE_FLAGS.has(ws[i])) i++;
      i++;
    }
    ws = dropCarriers(ws.slice(i));
  }
  return { ws, viaXargs };
}

/**
 * Whether a segment is one of the version-only interpreter calls in `INERT_VERSION_SEGMENTS`:
 * nothing else in the segment, no `xargs` (what it appends comes from stdin), and no env prefix that
 * could name a program (`NODE_OPTIONS=--require=…`), the same test the `NET_VERBS` branch applies.
 * The flag-alone part is `_readonly.ts`'s, so plan mode and this reader cannot disagree about it.
 */
function inertVersionSegment(seg: string, eff: { ws: string[]; viaXargs: boolean }): boolean {
  if (eff.viaXargs || !inertVersionArgs(eff.ws[0] ?? '', eff.ws.slice(1))) return false;
  return envPrefixHarmless(seg);
}

// Whether any segment's verb is one of `NET_VERBS`. Read only to pick the substitution denial's
// remedy in the footer ("run the git/gh/hf read on its own" vs "ask the user"), since the
// substitution branch returns before the segment walk and has no `blockedBy` to offer. Same masked
// split the walk uses, so a `gh` sitting in an argument (`grep -rn gh src/`) does not count as a
// read the model can be sent to run on its own.
function namesNetVerb(c: string): boolean {
  const masked = maskQuoted(c).replace(REDIRECT_AMP_RE, m => ' '.repeat(m.length));
  return splitSegments(c, masked).some(seg =>
    NET_VERBS.has(effectiveWords(seg.trim()).ws[0] ?? ''),
  );
}

/**
 * Whether `command` may run sandboxed WITH network: every segment is a `NET_VERBS` command or one
 * of the read-only inspection commands a model pages their output through (`| sed -n '1,300p'`,
 * `| wc -l`, `| xargs gh …`). The writes half of the profile is unchanged either way — this only
 * decides whether `(deny network*)` is in it. An allowlist, so an unrecognized verb means denied:
 * the cost of a wrong `false` is one footer telling the model what happened, the cost of a wrong
 * `true` is the guarantee.
 */
export function networkAllowedFor(command: string): boolean {
  return networkDecision(command).allowed;
}

/**
 * The classifier's verdict with, when denied, the segment that cost a `gh`/`git` pipeline its
 * allow — `git fetch && npm test` is denied because of `npm`, and the footer can say so instead of
 * "ask the user", since the model's own remedy is to run the git half by itself. A line denied for
 * a command substitution reports `substitution` on the same footing, whatever its verb: the cause
 * is the model's own construct, and the footer names it rather than blaming DNS/credentials.
 */
export function networkDecision(command: string): {
  allowed: boolean;
  blockedBy?: string;
  substitution?: boolean;
} {
  // A heredoc body is data: its lines would otherwise split into segments whose "verb" is prose,
  // and `gh issue comment 1 --body-file - <<'EOF' …` — the standard way a model writes a multi-line
  // comment — would be denied every time. That is true of the VERB question only, though: a body
  // whose delimiter was NOT quoted is expanded by the shell, so a `$(…)` in it runs on whatever
  // network the line's `git`/`gh` verb was granted, and the verb split cannot see it there. Dropped
  // bodies answer the verb question and are then re-read for the substitution one.
  const c = stripHeredocs(command).trim();
  const expanding = expandingHeredocBodies(command);
  if (!c) return { allowed: false };
  // Reported so the footer can name the substitution: it is the model's own construct, and the
  // generic arm blames DNS/credentials instead — wrong whatever the line's verb, so this is not
  // gated on a git/gh/hf verb. Whether the remedy the footer offers is "split the call" or "ask
  // the user" depends on that, and is the footer's question (`namesNetVerb`).
  if (hasExecutableSubstitution(c) || expanding.some(hasRawSubstitution)) {
    return { allowed: false, substitution: true };
  }
  const masked = maskQuoted(c).replace(REDIRECT_AMP_RE, m => ' '.repeat(m.length));
  const all = splitSegments(c, masked).map(s => s.trim());
  const separators = masked.match(SEPARATOR_RE) ?? [];
  const segments = all
    .map((seg, index) => ({ seg, index }))
    // `cd` carries no read of its own, and the shell grammar around a loop carries no command at all.
    .filter(({ seg }) => seg && !/^cd(?:\s|$)/.test(seg) && !SHELL_STRUCTURE_RE.test(seg));
  if (segments.length === 0) return { allowed: false };
  let net = false;
  let blockedBy: string | undefined;
  for (const { seg, index } of segments) {
    const eff = effectiveWords(seg);
    const { ws, viaXargs } = eff;
    const verb = ws[0];
    if (!verb) return { allowed: false };
    const args = ws.slice(1);
    if (NET_VERBS.has(verb)) {
      if (!envPrefixHarmless(seg)) return { allowed: false };
      if (verb === 'git') {
        // What `xargs` appends comes from stdin and what the shell expands is decided at run time, so
        // neither is an argument this reader has seen (#910): `echo --upload-pack=./x.sh . | xargs
        // git ls-remote` ran the program. `gh`/`hf` keep both shapes, which their verb tables bound.
        if (viaXargs || (seg.match(WORD_RE) ?? []).some(shellExpandsWord)) {
          return { allowed: false };
        }
        if (gitArgsRunProgram(args)) return { allowed: false };
      }
      if (verb === 'gh' && ghApiReadsFile(args)) return { allowed: false };
      net = true;
      if (viaXargs && !xargsFedByRemoteRead(all, separators, index)) blockedBy ??= 'xargs';
    } else if (RETURN_FILTERS.has(verb)) {
      if (!returnFilterAllowed(all, separators, index)) blockedBy ??= verb;
    } else if (!NET_PIPE_COMMANDS.has(verb)) {
      // `node --version` beside a `gh` read is inert; the table's comment says what makes it provable.
      if (!inertVersionSegment(seg, eff)) blockedBy ??= verb;
    } else if (verb === 'find' && args.some(a => FIND_EXEC_RE.test(a))) {
      return { allowed: false };
    }
  }
  if (!net) return { allowed: false };
  return blockedBy ? { allowed: false, blockedBy } : { allowed: true };
}

// Filters allowed only on what a `gh`/`git` read returned (#648: `gh api … --jq .content | base64 -d`
// lost its network to `base64`). They open no socket and run no program, but in front of a network
// command they pack a file into one URL-safe argument (`base64 -i .env | tr -d '\n' | xargs gh api …`),
// so they are not in `NET_PIPE_COMMANDS`, whose members may sit anywhere.
// `awk` is one only with a program that selects and prints (`_awk.ts`), since any other can run a command.
const RETURN_FILTERS = new Set(['base64', 'tr', 'jq', 'awk']);
const BASE64_DECODE_FLAGS = new Set(['-d', '-D', '--decode']);
// No flag that loads a file (`-f`, `-L`, `--slurpfile`, `--rawfile`, `--args`).
const JQ_FLAG_RE =
  /^(?:-[rjcesSnaMC]+|--(?:raw-output|join-output|compact-output|exit-status|slurp|sort-keys|null-input|ascii-output|monochrome-output|color-output|tab))$/;
const OUTPUT_REDIRECT_RE = /^(?:\d*|&)>>?(?!&)/;

// `-F` and one program. Any other flag (`-f`, `-v`) or a second operand, which names a file, refuses.
function awkReadsOnlyStdin(args: string[]): boolean {
  let i = 0;
  if (args[i] === '-F') i += 2;
  else if (args[i]?.startsWith('-F')) i++;
  return args.length === i + 1 && awkProgramOnlyPrints(args[i]);
}

/** Whether a filter segment reads its stdin only: no file operand, no `<`, no word the shell expands. */
function filterReadsOnlyStdin(seg: string): boolean {
  if (seg.replace(WORD_RE, '').trim() !== '' || maskQuoted(seg).includes('<')) return false;
  const args: string[] = [];
  const raw = seg.match(WORD_RE) ?? [];
  for (let i = 1; i < raw.length; i++) {
    if (/^\d*>&\d$/.test(raw[i])) continue;
    const redirect = OUTPUT_REDIRECT_RE.exec(raw[i]);
    if (redirect) {
      if (redirect[0] === raw[i]) i++; // the target is the next word
      continue;
    }
    if (shellExpandsWord(raw[i])) return false;
    args.push(words(raw[i])[0] ?? '');
  }
  switch (raw[0]) {
    case 'base64':
      return args.length > 0 && args.every(a => BASE64_DECODE_FLAGS.has(a));
    case 'jq':
      return args.filter(a => !JQ_FLAG_RE.test(a)).every((a, i) => i === 0 && !a.startsWith('-'));
    case 'tr':
      return true; // takes no file
    case 'awk':
      return awkReadsOnlyStdin(args);
    default:
      return false;
  }
}

/**
 * Whether the filter at `index` only sees what a network read returned and cannot feed another one:
 * a `gh`/`git` segment comes before it in the same pipeline, and every segment after it there is a
 * plain inspection command or another such filter, by its first word (so no `xargs`, no wrapper, no
 * loop). A loop whose output is piped on (`done | xargs gh …`) refuses, since the pipe is out of sight
 * of the segments inside it.
 */
function returnFilterAllowed(segments: string[], separators: string[], index: number): boolean {
  if (!filterReadsOnlyStdin(segments[index])) return false;
  const pipes = separators.map(s => /^\|&?$/.test(s.replace(/[\r\n]/g, '')));
  // Empty segments come from a separator split by whitespace (`|` newline), so they join two pipes.
  const pipedAfter = (i: number): boolean =>
    pipes[i] || (segments[i + 1] === '' && i + 1 < pipes.length && pipedAfter(i + 1));
  if (segments.some((s, i) => /^done(?:\s|$)/.test(s) && pipedAfter(i))) return false;
  let fromNetwork = false;
  for (let i = index - 1; i >= 0 && (pipes[i] || segments[i] === ''); i--) {
    if (NET_VERBS.has(effectiveWords(segments[i]).ws[0] ?? '')) fromNetwork = true;
  }
  if (!fromNetwork) return false;
  for (let i = index; i < pipes.length && pipedAfter(i); i++) {
    const next = segments[i + 1];
    if (next === '') continue;
    const verb = words(next)[0] ?? '';
    if (!NET_PIPE_COMMANDS.has(verb) && !filterReadsOnlyStdin(next)) return false;
  }
  return true;
}

// `gh api -X GET search/code -F q=@.env` puts a file's contents in the URL, and a GET is not flagged.
function ghApiReadsFile(args: string[]): boolean {
  return args[0] === 'api' && args.some(a => a.includes('=@') || /^--input(?:=|$)/.test(a));
}

// Commands that cut down a list on its way into `xargs`, with the operands each may take: a number is
// a flag's value (`head -n 5`), and grep's one pattern. Any other operand could be a file.
const LIST_FILTER_OPERANDS: Record<string, number> = {
  head: 0,
  tail: 0,
  sort: 0,
  uniq: 0,
  grep: 1,
};

function listFilterReadsOnlyStdin(seg: string): boolean {
  if (filterReadsOnlyStdin(seg)) return true;
  const raw = seg.match(WORD_RE) ?? [];
  const allowed = LIST_FILTER_OPERANDS[raw[0] ?? ''];
  if (allowed === undefined || maskQuoted(seg).includes('<')) return false;
  if (raw.some(shellExpandsWord)) return false;
  const args = words(seg).slice(1);
  // `-f file`, `-r`, and the long flags that name a file (`--file`, `--files0-from`, `--recursive`).
  if (args.some(a => /^-[a-zA-Z]*[fFrRT]|^--(?:file|recursive|deref)/.test(a))) return false;
  return args.filter(a => !a.startsWith('-') && !/^\d+$/.test(a)).length <= allowed;
}

/**
 * Whether what `xargs` hands a `gh`/`hf` command came from a remote read or from the command's own
 * text. `xargs` puts its stdin in that command's arguments, which go out in the request, so a local
 * file upstream (`cat .env | xargs -I{} gh api "search/code?q={}"`) is a file sent out. The shape the
 * `/review` skill uses, `gh pr view … | xargs -I{} gh issue view {}`, is the one this keeps.
 */
function xargsFedByRemoteRead(segments: string[], separators: string[], index: number): boolean {
  if (maskQuoted(segments[index]).includes('<')) return false;
  for (let i = index - 1; i >= 0; i--) {
    if (segments[i] === '') continue; // `|` then a line break leaves one between the two
    if (!/^\|&?$/.test(separators[i].replace(/[\r\n]/g, ''))) return false;
    if (listFilterReadsOnlyStdin(segments[i])) continue;
    const { ws, viaXargs } = effectiveWords(segments[i]);
    if (viaXargs || maskQuoted(segments[i]).includes('<')) return false;
    if (ws[0] === 'echo') {
      return !(segments[i].match(WORD_RE) ?? []).some(shellExpandsWord);
    }
    return ws[0] === 'gh' || ws[0] === 'glab' || ws[0] === 'hf';
  }
  return false;
}

export type SandboxPlan = { args: string[] } | { reason: string };

let execAvailable: boolean | undefined;

/** Cached: the binary's presence is a property of the machine, not of the command. */
export function sandboxExecAvailable(): boolean {
  if (execAvailable === undefined) {
    execAvailable = process.platform === 'darwin' && hasSandboxExec();
  }
  return execAvailable;
}

function hasSandboxExec(): boolean {
  try {
    const r = spawnSync(
      '/usr/bin/sandbox-exec',
      ['-p', '(version 1)(allow default)', '/bin/sh', '-c', ':'],
      {
        stdio: 'ignore',
        timeout: 5_000,
      },
    );
    // Exit 0, not just "it ran": nested inside another Seatbelt sandbox the binary exists but
    // sandbox_apply fails (exit 71), and every command would then fail instead of failing open.
    return r.status === 0 && r.error === undefined;
  } catch {
    return false;
  }
}

// Exported for tests, which need each case to start from a clean probe.
export function resetSandboxCache(): void {
  execAvailable = undefined;
  gitDirs.clear();
  profileProbes.clear();
}

/**
 * How to run a command under the sandbox, or why it can't be sandboxed.
 *
 * The only case that is genuinely void is a cwd whose `(subpath …)` covers the whole filesystem —
 * then the filesystem half of the profile asserts a protection that doesn't exist and claiming it
 * would be worse than not starting. A *broad* cwd (`$HOME`) keeps the network half plus everything
 * outside it; the two halves degrade independently, so it is sandboxed and the receipt says so.
 */
export function sandboxPlan(cwd: string, opts: SandboxOptions): SandboxPlan {
  if (!sandboxExecAvailable()) {
    return { reason: process.platform === 'darwin' ? 'sandbox-exec unavailable' : 'macOS only' };
  }
  // The WORKDIR param MUST be the symlink-resolved path. Seatbelt matches `(subpath …)` against the
  // real path the kernel sees, while reika's cwd is whatever the user typed — and on macOS `/tmp` is
  // a symlink to `/private/tmp`, so `-D WORKDIR=/tmp/proj` matches NOTHING.
  //
  // That failure mode is why this comment is long: an unmatched WORKDIR means `(deny file-write*)`
  // denies the whole filesystem, *including creating any new file inside cwd* — `mkdir -p src` fails
  // with `Operation not permitted` and a heredoc can't write its target. Writes to files that already
  // exist still succeed, so it looks like a partial, confusing failure rather than a profile bug, and
  // it silently turns the sandbox into something the model cannot work in at all. Measured, and the
  // only reason it was caught is that `_treediff`'s tests failed on a tmpdir cwd.
  //
  // `realpath` also resolves the reverse case for free: a user whose project sits behind a symlink
  // gets the path the kernel will actually see.
  const root = dirname(cwd) === cwd;
  if (root) return { reason: `cwd is the filesystem root (${cwd})` };
  let resolved: string;
  try {
    resolved = realpathSync.native(cwd);
  } catch {
    return { reason: `cwd does not resolve (${cwd})` };
  }
  // A symlink to `/` is the root too, and would otherwise get `(subpath "/")` under a receipt
  // claiming confinement.
  if (dirname(resolved) === resolved) return { reason: `cwd resolves to the filesystem root` };
  // Same realpath rule for every other allowed dir: `os.tmpdir()` is `/var/folders/…/T`, a symlink
  // hop away from the `/private/var/…` the kernel matches. Each falls back to a path the profile
  // already covers, so an unresolvable dir costs nothing rather than an unbound param (exit 65).
  const params = sandboxParams(cwd, resolved, opts.writePaths);
  const args = ['-p', sandboxProfile(opts)];
  for (const [k, v] of Object.entries(params)) args.push('-D', `${k}=${v}`);
  const failure = profileLoadFailure(args);
  return failure ? { reason: failure } : { args };
}

const profileProbes = new Map<string, string | null>();

/**
 * Why `sandbox-exec` will not load these exact args, or null when it does. A generator bug (a bad
 * rule, an unbound param) makes it exit 65 having run nothing, so every command would fail. Asking
 * here, against `:`, settles that before a model's command exists (#738): the old check read the
 * refusal off the confined command's own output, and `echo 'sandbox-exec: x' >&2; exit 65` bought
 * itself an unconfined rerun. The probe runs the same bytes the command will get, and loading
 * depends on nothing else, so a pass here means the real run loads too, and its exit 65 is its own.
 *
 * Only a refusal counts. A timeout or spawn error reads as loaded: assuming it failed would let a
 * swapping machine switch the sandbox off, where assuming it loaded costs at worst a command that
 * fails closed, visibly. Cached per argv: at most one per cwd and network setting.
 */
export function profileLoadFailure(args: string[]): string | null {
  const key = args.join('\0');
  const cached = profileProbes.get(key);
  if (cached !== undefined) return cached;
  let failure: string | null = null;
  try {
    const r = spawnSync('/usr/bin/sandbox-exec', [...args, '/bin/sh', '-c', ':'], {
      stdio: ['ignore', 'ignore', 'pipe'],
      encoding: 'utf8',
      timeout: 5_000,
    });
    // `:` cannot fail, so any exit but 0 is sandbox-exec's own (65 a parse or bind error, 71 apply).
    if (r.error === undefined && r.status !== null && r.status !== 0) {
      const detail = r.stderr.trim().split('\n')[0] ?? '';
      failure = `the sandbox profile failed to load (sandbox-exec exit ${r.status}${detail ? `: ${detail}` : ''})`;
    }
  } catch {
    // Spawn threw: same as a timeout, read as loaded.
  }
  profileProbes.set(key, failure);
  return failure;
}

/** The `-D` bindings for the profile's params. Exported so tests can prove every param is bound
 *  even where `sandboxPlan` refuses (nested seatbelt exits 71, but still parses the profile). */
export function sandboxParams(
  cwd: string,
  resolved: string,
  writePaths: SandboxWritePath[] = [],
): Record<string, string> {
  const home = homedir();
  const extra = Object.fromEntries(writePaths.map((p, i) => [writePathParam(i), p.path]));
  return {
    ...extra,
    WORKDIR: resolved,
    GITDIR: gitDirToBind(cwd, resolved) ?? NO_GITDIR,
    TMPDIR: realOr(tmpdir(), '/private/tmp'),
    USERCACHE: realOr(join(home, 'Library', 'Caches'), resolved),
    XDGCACHE: realOr(process.env.XDG_CACHE_HOME || join(home, '.cache'), resolved),
  };
}

/** GITDIR when there is none to bind: an unbound param exits 65, and nothing can exist under the
 *  `/dev/null` device, so every rule naming it matches nothing. */
export const NO_GITDIR = '/dev/null/reika-no-gitdir';

function realOr(path: string, fallback: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return fallback;
  }
}

const gitDirs = new Map<string, string | null>();

/** The repo's common git dir unless it is cwd's own `.git`: one inside cwd under another name
 *  (`--separate-git-dir`, a dotfiles repo) escapes the name-based denies. Cached per cwd. */
function gitDirToBind(cwd: string, resolvedCwd: string): string | null {
  const cached = gitDirs.get(cwd);
  if (cached !== undefined) return cached;
  let dir: string | null = null;
  try {
    const out = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
    }).trim();
    const abs = realOr(isAbsolute(out) ? out : resolve(cwd, out), '');
    if (abs && abs !== join(resolvedCwd, '.git')) dir = abs;
  } catch {
    // not a repo, or no git — nothing to allow
  }
  gitDirs.set(cwd, dir);
  return dir;
}

/** The `spawn` argv for a sandboxed command. `-D` params, never interpolated — a cwd containing `"`
 *  or `)` would otherwise escape the `(subpath "…")` form. */
export function sandboxArgv(
  plan: SandboxPlan,
  command: string,
): { cmd: string; args: string[] } | undefined {
  if (!('args' in plan)) return undefined;
  return { cmd: '/usr/bin/sandbox-exec', args: [...plan.args, '/bin/sh', '-c', command] };
}

/** Whether this cwd is broad enough that the filesystem guarantee is visibly weaker. */
export function isBroadWorkdir(cwd: string, home = homedir()): boolean {
  // The ROOT of an external volume, not every project on one: `/Volumes/SSD/code/proj` is an
  // ordinary cwd, and telling its owner "most of your files" are exposed would be false.
  return cwd === home || cwd === '/' || /^\/Volumes\/[^/]+\/?$/.test(cwd);
}

/** Said in the receipt rather than the summary: the model reads the summary, the user reads this. */
export function broadWorkdirNotice(cwd: string, home = homedir()): string {
  // Leads with the condition, like the other receipts ("Typecheck passed — …"): the label before
  // the em dash is what Scrollback tints, and "Shell commands run sandboxed with a broad working
  // directory (~)" was past NOTICE_LEAD_MAX, so it had no lead to tint.
  return (
    `Broad working directory (${cwd.replace(home, '~')}) — shell commands run sandboxed there, ` +
    'writes confined to it, which for this directory is most of your files. Denied outside it: ' +
    '/etc, /usr, /Library, /Applications, other volumes and other users. Read the shell command’s ' +
    'output for what a denial actually blocked.'
  );
}

/** The user-facing receipt that this cwd's auto-approved commands run sandboxed. Once per cwd, not
 *  per command: the confinement is a property of the session, and a line under every chip
 *  repeating the command the chip already shows doubled the scrollback. Not sent to the model. */
export function sandboxNotice(
  cwd: string,
  writePaths: SandboxWritePath[] = [],
  home = homedir(),
): string {
  const dirs =
    writePaths.length > 0
      ? 'temp and cache dirs and REIKA_SANDBOX_WRITE_PATHS'
      : 'temp and cache dirs';
  return (
    `Shell commands run sandboxed: writes confined to ${cwd.replace(home, '~')}, ${dirs}; ` +
    'network denied except loopback and git/gh/hf. A command you approve at a prompt runs unsandboxed.'
  );
}

// What a Seatbelt network denial looks like from inside the client, measured under the profile. DNS
// answers (it runs over a unix socket, which is allowed), so the denial lands on connect(): curl and
// git "Couldn't connect to server" (rc 7), node `connect EPERM`, npm `code EPERM`, python "[Errno 1]
// Operation not permitted", ssh "connect to host … port 22: Operation not permitted", docker
// "connect: operation not permitted". The resolver shapes stay for a machine whose DNS goes another
// way: "Could not resolve host", `getaddrinfo ENOTFOUND`, "nodename nor servname", "no such host".
// Python's `[Errno 1] Operation not permitted` is a network denial only WITHOUT a trailing quoted
// path — with one (`PermissionError: [Errno 1] Operation not permitted: '/Users/x/f'`) it is a write.
const NET_DENIAL_RE =
  /couldn.t connect to server|connect EPERM|code EPERM|\[Errno 1\] Operation not permitted(?!: ')|connect(?: to host \S+ port \d+)?: operation not permitted|could ?n.t resolve host|unable to resolve host|ENOTFOUND|EAI_AGAIN|EAI_NONAME|getaddrinfo|nodename nor servname|no such host|name resolution|network is unreachable/i;

// The same refusal as `gh` and `git` themselves print it, a whole line: what a pipeline that exits 0
// is read by (#648), since `NET_DENIAL_RE`'s loose words also match a passing suite's test names.
const NET_CLIENT_DENIAL_RE =
  /^(?:(?:[A-Z][a-z]+ "https?:\/\/[^"\n]+": )?dial tcp \S+: connect: operation not permitted|error connecting to \S+|fatal: unable to access '[^'\n]+': .*couldn.t connect to server.*|ssh: connect to host \S+ port \d+: Operation not permitted)\s*$/im;

// A write the profile refused: `<prog>: <path>: Operation not permitted` from the shell and
// coreutils (behind any `<runner>: ` prefixes — turbo, pnpm -r, a go error chain — or indentation),
// go's `open <path>: …` with no colon after the verb, git's bare absolute `<path>: …`, node's and
// python's mid-line shapes, and (#723) two forms the slash requirement dropped:
//
// - a SLASHLESS path, which only a file verb may introduce: `rm -rf .git` prints `rm: .git:
//   Operation not permitted`, `mv .git .g` prints `mv: rename .git to .g: …` and `tee config` from
//   inside `.git` prints `tee: config: …`; `sed -i` names no path at all (`sed: rename(): …`,
//   measured on macOS sed). Since #706 these are among the refusals a model is likeliest to cause,
//   and the slash dropped them. Making the slash
//   optional after ANY `<prog>: ` instead would match `docker: connect: operation not permitted`, a
//   network denial, and the write line would then point the model at the wrong thing.
// - a quoted path before the phrase, which is git's form for the same refusals: `fatal: cannot copy
//   '…/templates/hooks/commit-msg.sample' to '…/.git/hooks/commit-msg.sample': Operation not
//   permitted`, what `git init` prints now that #706 denies the hook copy. The quotes and spaces put
//   it out of reach of the path forms above, and the tail is the only part of git's line that does
//   not change with the message. It must sit behind git's own `fatal:`/`error:`, so a test title
//   quoting a path is not one, and a quoted URL is not a path: `fatal: unable to access
//   'https://…/': Operation not permitted` is a network shape.
// - git's config refusal, `error: could not write config file .git/config: Operation not
//   permitted` — what `git config` prints since #706 (measured; `lock` is the same message when the
//   lock file is the refused one), with no verb or slash in front of the path.
//
// Python's `[Errno 1] Operation not permitted: '<path>'` takes a relative path too (`'.git/config'`);
// the `[Errno 1]` is what keeps a quoted test name or host from reading as one.
//
// All but node's must END the line (#720): quoted text — a comment, a fixture string, a grep hit —
// carries text after the phrase, and prose before the path must end in `: ` or be a single verb, so a
// sentence that quotes the error is not a refusal. A denial line quoted whole at column 0 and node's
// mid-line shape still read as one.
//
// The prefix in front of every form below is an ALLOWLIST of what runners print (#726). #720 allowed
// any `.*: ` here so that a runner's column reached a shape added for the shell's own output, and
// that is what let a line which only QUOTES a refusal read as one whenever the quote sat behind a
// colon column of its own — the assertion header a failing test prints over the fixture it compared
// (`Expected: rm: .git: Operation not permitted`, and `AssertionError: /bin/sh: /Users/x/f: Operation
// not permitted`, which is not a hypothetical: it is reika's own `_sandbox.test.ts` failing under the
// `| grep -E "AssertionError|expected"` a model wraps it in), a diff's added/removed line (`+ mkdir:
// /Users/x: …`, what `gh pr diff` of such a fixture prints), and git's own quoted form behind either
// (`Expected: fatal: cannot copy '…' to '….git/hooks/…': Operation not permitted`). Each produced the
// write footer and the once-per-cwd `REIKA_SANDBOX=0` receipt for a write that never happened — the
// #720 class, which #725 widened the exposure of by scanning a run's 4MB tail, not just its 64KB
// head. So the prefix is these five shapes, one source for all the forms below, and a runner nobody
// listed loses its footer rather than the rest of the class getting through: a miss costs one
// footer, a false hit costs a footer AND that receipt.
//
//   `name: ` / `name build: `   turbo's `web:build: `, pnpm -r's `packages/web build: `
//   `[n] `                      a job or worker number, padded or not (`[0] `, `[1]   `)
//   `name | `                   concurrently's column (`web:build | `)
//   indentation                 a test runner printing an indented line
//   `go: <prose>: `             go's error chain, whose middle segment is prose and cannot be a name
//
// What may NOT be one is assertion vocabulary, refused BY NAME because it is name-shaped: a
// capitalized header (`Expected: `/`Received: `/`Actual: `/`AssertionError: `, the last measured, the
// rest the issue's, and the bare `Error: ` a test prints over a thrown fixture string) is a value being compared, never a runner — and a runner's own column in front
// does not make it one: `web:build: Expected: …` is the issue's red suite under turbo, the word can
// end a column as its trailing token (`run: Expected: `), and the go chain's prose segment can carry
// it (`go: x: Expected: `). So the vocabulary is checked where a name starts AND at the `:` that ends
// a column (the `(?<!…)` before each terminator), and a go chain stops at the first segment that
// ends in it, not only at the line's first token. A diff's
// `+ `/`- ` marker needs no
// rule of its own — a column cannot start with one, which is also why a column-0 `-bash: /x: …` (a
// login shell naming itself) is dropped: at column 0 the marker and the shell's name are the same
// character. A line number is not a column either, so a name must carry a letter somewhere — that is
// what keeps `668:  mkdir: /x: Operation not permitted`, a `grep -n` hit on an indented denial, out;
// a runner that numbers its lines brackets the number (`[0] `), form or not.
//
// What is left is one-directional and stated: a runner whose column is one of the shapes above keeps
// its footer, and adding one belongs on the list rather than back in the open form. Replayed over the
// 7,335 `bash` outputs saved in a session history (32,418 distinct lines, `evals/sandboxdenial-replay.ts`),
// this changed one verdict — the `AssertionError: ` line above — and lost no runner shape.
// `error` is the generic header a test prints over a thrown fixture string (`Error: rm: .git: …`); no
// runner is named for it, and git's own `error: … '…': …` form is matched as a form, not a column.
const RUNNER_VOCABULARY = String.raw`(?:expected|received|actual|assertionerror|error)`;
const RUNNER_NAME = String.raw`(?=[^\s|]*[A-Za-z])[^\s|+-][^\s|]*`;
// One column, anchored at the start of what is left of the line. Matched one at a time by
// `isRefusalBehindRunnerColumns` rather than repeated inside one regex: a name may contain `:`
// (`web:build`), so `a: b: ` splits into columns more than one way, and a quantified group over
// those overlapping readings backtracks exponentially on a line of repeated `x: ` segments — over
// a run's 4MB tail, on the main thread. Alternation order is the tie-break the regex no longer gets
// from backtracking: `name: ` before `name build: `, or `/bin/sh: /x/f: ` reads as one column.
const RUNNER_COLUMN_RE = new RegExp(
  String.raw`^(?:\[[^\]\r\n]*\][ \t]+|(?!${RUNNER_VOCABULARY}\b)${RUNNER_NAME}[ \t]+\|[ \t]+|(?!${RUNNER_VOCABULARY}\b)${RUNNER_NAME}(?<!\b${RUNNER_VOCABULARY}\b):[ \t]+|(?!${RUNNER_VOCABULARY}\b)${RUNNER_NAME}[ \t]+[^\s:]+(?<!\b${RUNNER_VOCABULARY}\b):[ \t]+)`,
  'i',
);
// go's chain is `go: <prose>: <prose>: <error>`, so its segments are cut at every `: ` in turn.
const GO_CHAIN_RE = /^go:[ \t]+/i;
const GO_SEGMENT_END_RE = new RegExp(String.raw`\b${RUNNER_VOCABULARY}$`, 'i');
// Deeper than any runner nests its columns or go its chain; it bounds the walk on a line that is
// nothing but `x: x: x: …`.
const MAX_RUNNER_COLUMNS = 8;
// A path may carry one token in front of its first slash — `~/x`, `./x`, `../x`, and the `~` a shell
// prints unexpanded when the command was quoted. It cannot start with `+`/`-` for the diff marker's
// reason: with the column above optional, an unconstrained token here would read `+/Users/x/.git:
// Operation not permitted` (the added-line form of a fixture) as a path.
const PATH_LEAD = String.raw`(?:[^\s:'"+-][^\s:'"]*)?`;
// The forms a refusal takes once the runner's columns are off the front of its line.
const FS_DENIAL_FORM_RE = new RegExp(
  [
    // `<prog>: <abs path>: …`, go's `open <abs path>: …`, git's bare `<abs path>: …`.
    String.raw`^(?:[a-z]+ )?${PATH_LEAD}\/[^:'"\r\n]*: operation not permitted[ \t]*$`,
    // A slashless path, which only a file verb may introduce.
    String.raw`^(?:rm|mv|cp|mkdir|touch|ln|tee): [^:'"\r\n]*: operation not permitted[ \t]*$`,
    String.raw`^sed: rename\(\): operation not permitted[ \t]*$`,
    // git's quoted-path form, behind its own `fatal:`/`error:` so a test title quoting a path is not one.
    // ` for writing` is what `git worktree add` prints for the pointer it may not write.
    String.raw`^(?:fatal|error): [^\r\n]*'(?![a-z][a-z0-9+.-]*:\/\/)[^'\r\n]*\/[^'\r\n]*'(?: for writing)?: operation not permitted[ \t]*$`,
  ].join('|'),
  'i',
);
// Shapes printed mid-line, so no column rule applies to them.
const FS_DENIAL_ANYWHERE_RE = new RegExp(
  [
    String.raw`could not (?:lock|write) config file [^\r\n]*: operation not permitted[ \t]*$`,
    String.raw`EPERM: operation not permitted, \w+ '`,
    String.raw`\[Errno 1\] operation not permitted: '[^'\r\n]+'[ \t]*$`,
  ].join('|'),
  'i',
);

function isRefusalForm(rest: string): boolean {
  return FS_DENIAL_FORM_RE.test(rest.replace(/^[ \t]+/, ''));
}

// A go chain carrying assertion vocabulary is a quote (`go: x: Expected: …`), so the walk stops at the
// first segment that ends in it rather than cutting past it.
function isRefusalBehindGoChain(rest: string): boolean {
  let from = rest.match(GO_CHAIN_RE)![0].length;
  if (isRefusalForm(rest.slice(from))) return true;
  for (let i = 0; i < MAX_RUNNER_COLUMNS; i++) {
    const cut = rest.indexOf(': ', from);
    if (cut === -1 || GO_SEGMENT_END_RE.test(rest.slice(from, cut))) return false;
    from = cut + 2;
    if (isRefusalForm(rest.slice(from))) return true;
  }
  return false;
}

function isRefusalBehindRunnerColumns(line: string): boolean {
  let rest = line;
  for (let i = 0; i <= MAX_RUNNER_COLUMNS; i++) {
    rest = rest.replace(/^[ \t]+/, '');
    if (isRefusalForm(rest)) return true;
    if (GO_CHAIN_RE.test(rest)) return isRefusalBehindGoChain(rest);
    const column = RUNNER_COLUMN_RE.exec(rest);
    if (!column) return false;
    rest = rest.slice(column[0].length);
  }
  return false;
}

// Where to send the model for the page it wanted. Keyed on the turn's tool list (the #377 rule: a
// result must not point at a tool the model does not have): minimal mode is bash alone, and an
// offline session registers neither web tool, so "use fetch_url" there is a phantom pointer the
// model will spend a round discovering. Unknown reads as the full agent set.
function webRoute(toolNames?: ReadonlySet<string>): string {
  const fetch = toolNames?.has('fetch_url') ?? true;
  const search = toolNames?.has('search') ?? true;
  if (!fetch && !search) {
    return 'There is no route to the web from here: ask the user for the page or the output.';
  }
  const parts: string[] = [];
  if (fetch) parts.push('use the fetch_url tool instead of curl');
  if (search) parts.push('the search tool instead of scraping');
  return `For a web page, ${parts.join(', and ')}.`;
}

// The exec refusal the setuid note at the top of the file is about, as the shell prints it: bare
// (`ps: …`), behind the shell (`/bin/sh: /bin/ps: …`, and `/bin/sh: line 1: /bin/ps: …` for a
// multi-line command) or behind a wrapper (`env: ps: …`, `xargs: ps: …`). `ps`/`top` must follow a
// line start or `: ` directly, with only `/bin/` or `/usr/bin/` allowed between, so a refused write to
// a path ending in `/top` (`mkdir: /Users/x/top: …`) is not mistaken for it.
const PS_DENIAL_RE = /(?:^|: )(?:\/(?:usr\/)?bin\/)?(?:ps|top): Operation not permitted/m;
const PS_DENIAL_LINE_RE =
  /^.*?(?:^|: )(?:\/(?:usr\/)?bin\/)?(?:ps|top): Operation not permitted.*$/gm;

// One output can carry both a ps refusal and a refused write — `ps aux | grep node; mkdir ~/x` —
// and `!ps` on the whole output dropped the write line for exactly the command that shows both
// (#723). Only the ps/top lines are blanked out of the write check: `/bin/ps: Operation not
// permitted` is a path by shape and is already explained by the ps note. One replace rather than a
// split and join, since this runs over up to 4MB of a run's tail.
function withoutPsDenials(output: string): string {
  return output.replace(PS_DENIAL_LINE_RE, '');
}

// Chromium's own line when its GPU, renderer or network process cannot apply its Seatbelt profile:
// macOS refuses a sandbox inside one, and every sandboxed command already runs in ours (#1172). At a
// line start only, so a grep hit or a test title quoting it is not one.
// Headless Chrome prefixes its helper's name and drops the period (`aperitif: Failed to initialize
// sandbox`); one bare word only, so a grep hit (`src/a.ts:3: // …`) is still not a launch.
const CHROMIUM_NESTED_SANDBOX_RE = /^\s*(?:[A-Za-z][\w-]*: )?Failed to initialize sandbox\b/m;

// `curl -s` prints nothing on a denial and exits 6 (could not resolve) or 7 (could not connect) —
// the one shape the output gate cannot see, so the exit status has to carry it.
const CURL_RE = /(?:^|[|;&(]\s*)(?:[A-Za-z_]\w*=\S*\s+)*curl(?![\w./-])/;

function lineEndFrom(text: string, from: number): number {
  const lf = text.indexOf('\n', from);
  const cr = text.indexOf('\r', from);
  if (lf === -1) return cr === -1 ? text.length : cr;
  return cr === -1 ? lf : Math.min(lf, cr);
}

/** The line of a sandboxed command's output that shows a write the profile refused, or null. The
 *  user-facing half: the footer tells the model not to fight it, the notice tells the user the flag
 *  exists (`bash.ts`). Returned whole so the footer can quote it when it is not in the payload. */
export function refusedWriteLine(output: string): string | null {
  const scanned = withoutPsDenials(output);
  // Every form carries the phrase, so only the lines that do are read — linear in the output.
  const phrase = /operation not permitted/gi;
  for (let found = phrase.exec(scanned); found; found = phrase.exec(scanned)) {
    const at = found.index;
    // A `\r` starts a line as a `\n` does (a progress bar redrawn over), as `^`/`$` read it under
    // the `m` flag; the quote is the whole `\n` line around it.
    const segStart = Math.max(scanned.lastIndexOf('\n', at), scanned.lastIndexOf('\r', at)) + 1;
    const segEnd = lineEndFrom(scanned, at);
    const segment = scanned.slice(segStart, segEnd);
    if (FS_DENIAL_ANYWHERE_RE.test(segment) || isRefusalBehindRunnerColumns(segment)) {
      const start = scanned.lastIndexOf('\n', at) + 1;
      const end = scanned.indexOf('\n', at);
      return scanned.slice(start, end === -1 ? undefined : end).trim();
    }
    phrase.lastIndex = segEnd;
  }
  return null;
}

// A quoted line is the model's only pointer to WHICH write failed when it sat past the payload head;
// a pathological one (a minified log on one line) must not become a 4MB footer.
const QUOTED_DENIAL_MAX_CHARS = 300;

// The line is the command's output, so a backtick in it would close the code span it is quoted in.
function quoteDenial(line: string): string {
  const safe = line.replaceAll('`', "'");
  return safe.length > QUOTED_DENIAL_MAX_CHARS
    ? `${safe.slice(0, QUOTED_DENIAL_MAX_CHARS)}…`
    : safe;
}

// A refused `.git` is a repo being created, most often by a test suite building one in temp (#1176):
// every such test fails here whatever the change did, and a model left to find that out itself
// stashed the user's work to re-run the suite on a clean tree.
const GIT_METADATA_PATH_RE = /(?:^|[\s/'"`])\.git(?:[\s/'"`:]|$)/;

/** Whether a refused-write line names git metadata, which no allowed path makes writable (#706). */
export function isGitMetadataRefusal(line: string): boolean {
  return GIT_METADATA_PATH_RE.test(line);
}
const GIT_REPO_REFUSAL_NOTE =
  ' The path is git metadata, which a sandboxed command cannot write even in temp, so a test or ' +
  'script that creates a git repo fails here whatever your change does. If every failure ' +
  'is that, say so and ask the user to run it outside reika; do not stash or revert work to check. ' +
  'A git command refused here may have done part of its work first, so look at what it left before ' +
  'you run it again or hand it to the user.';

/**
 * What the model is told when a sandboxed command exits non-zero.
 *
 * Three things it has to stop, all failure text a model repairs in the wrong direction. Filesystem
 * denials name the path, so they get one line only — that it is the sandbox, not something sudo
 * fixes. The other two kinds do more:
 *
 * - Network. A Seatbelt denial there never says "permission": `curl` reports `Could not resolve
 *   host` (rc 6, and nothing at all under `-s`), `git push` says "make sure you have the correct
 *   access rights" (SSH keys) and `npm install` says "make sure your 'proxy' config is set
 *   properly" (proxy config). Classic spiral setup.
 * - `ps`/`top`, which cannot be exec'd under seatbelt at all (see the note near the top of this
 *   file). `ps aux | grep …` is an ordinary thing to reach for — "is the server up?" — and the
 *   denial reads exactly like a broken pipeline.
 *
 * Gated on the OUTPUT carrying a denial's signature, not on the command's name. A name gate
 * (`git`, `npm`, `go`, `cargo`) fired on every red `npm test`, every `cargo test` failure and
 * `git diff --exit-code`'s exit 1 — the exact misattribution the footer exists to prevent, and one
 * that trains the model to blame the sandbox for a genuine failure. `ps` in an argument (`docker
 * ps`, `grep ps`) is the same mistake on the other note.
 */
// pnpm wraps its error over several lines and npm calls it a permissions problem, so neither says the
// network was denied. Read on the text alone: `pnpm run typecheck 2>&1 | head` exits 0 (#1497).
const PNPM_DOWNLOAD_DENIED_RE =
  /^\s*(?:Error: )?\[?ERR_PNPM_\w*FETCH\w*[\s\S]*?(?:Operation not permitted|\bEPERM\b)/m;
const NPM_DOWNLOAD_DENIED_RE =
  /^npm (?:error|ERR!) code EPERM\s[\s\S]*?^npm (?:error|ERR!) FetchError: request to \S+ failed/m;

function installDeniedNote(output: string, canApprove: boolean): string {
  const install = PNPM_DOWNLOAD_DENIED_RE.test(output)
    ? 'pnpm install --frozen-lockfile'
    : NPM_DOWNLOAD_DENIED_RE.test(output)
      ? 'npm install'
      : '';
  if (!install) return '';
  const what =
    'Packages are missing here and could not be downloaded, because this command had no network. ';
  return canApprove
    ? what +
        `Run \`${install}\` as its own bash call: it asks the user first, then runs outside the ` +
        'sandbox with the network. Then run this command again.'
    : what +
        'No install can download them in this session, and `--offline` fails here too. Ask the user ' +
        `to run \`${install}\` in this folder.`;
}

export function sandboxFooter(
  command: string,
  code: number | null,
  output: string,
  opts: {
    network: boolean;
    toolNames?: ReadonlySet<string>;
    // Whether a flagged command would reach a user who can approve it.
    canApprove?: boolean;
    // The refused-write line found in a wider scan than `output` (the run's tail, past the payload
    // head); computed from `output` when absent.
    refusedWrite?: string | null;
  },
): string {
  if (code === null) return '';
  const lines: string[] = [];
  const ps = PS_DENIAL_RE.test(output);
  // The ps and network notes are gated on a non-zero exit as well as the text (but see
  // `deniedSilently`): a red run is when they are read, and `curl …; echo rc=$?` exiting 0 is the
  // model already handling it. A refused write is gated on its shape alone — `mkdir ~/x; echo ok`
  // exits 0 with the denial in its output, and nothing else would attribute it.
  const failed = code !== 0;
  if (ps && failed) {
    lines.push(
      '`ps`/`top` cannot be run under the local sandbox at all — that "Operation not permitted" is ' +
        'the sandbox, not process state. Read /proc-style equivalents a plain file read can answer ' +
        '(a pid file, `lsof`, the output of the command you started) instead of retrying it.',
    );
  }
  // On the text alone, as the write line is: the launch is usually piped (`electron . 2>&1 | tail`),
  // which hides the exit status. Measured on Electron 41 under the profile: `--no-sandbox` alone runs
  // with the GPU (Metal) on, so `--disable-gpu`, where a model goes next, only costs it the GPU.
  if (CHROMIUM_NESTED_SANDBOX_RE.test(output)) {
    lines.push(
      'Chromium/Electron cannot start its own sandbox inside this one (macOS refuses a sandbox ' +
        'within a sandbox), so its GPU and renderer processes die at launch — not a bug in the app. ' +
        'Launch it with `--no-sandbox`; that keeps the GPU, so do not add `--disable-gpu`. Pass ' +
        '`--user-data-dir=` a temp dir too, since its default profile under ~/Library is not writable here.',
    );
  }
  const curlDenied = CURL_RE.test(command) && (code === 6 || code === 7);
  // `gh api … | python3 … | head` exits 0 whatever `gh` did, so there the client's own error line
  // stands in for the exit status, and only where the command itself says what cost it the network.
  const deniedSilently = !failed && !opts.network && NET_CLIENT_DENIAL_RE.test(output);
  const verdict = networkDecision(command);
  const causeKnown =
    verdict.blockedBy !== undefined ||
    (verdict.substitution === true && namesNetVerb(stripHeredocs(command).trim()));
  const installNote = opts.network ? '' : installDeniedNote(output, opts.canApprove ?? false);
  if (installNote) {
    lines.push(installNote);
  } else if (
    (failed && !opts.network && (NET_DENIAL_RE.test(output) || curlDenied)) ||
    (deniedSilently && causeKnown)
  ) {
    // A gh/git/hf pipeline denied because of a sibling command — or any line denied because it
    // carries a command substitution — gets its cause named. Where the model can fix it itself the
    // remedy says what to do ("ask the user" there would be the wrong one); where it has no
    // git/gh/hf read to run alone, splitting the call is still the first move, and asking the user
    // is the honest fallback. Nothing here says "not your fault": a substitution is the model's own
    // construct.
    const { blockedBy, substitution } = verdict;
    const subBase =
      'Network access is denied — this line ran without network because it contains a command ' +
      'substitution (`$(…)` or backticks), which can run any command. ';
    lines.push(
      substitution
        ? subBase +
            (namesNetVerb(stripHeredocs(command).trim())
              ? 'Run the git/gh/hf read as its own bash call, and do the `$(…)` step in a second call.'
              : 'Re-run it without the `$(…)` (do that step in a second call); if it genuinely ' +
                'needs the network, say so and ask the user to run it.')
        : blockedBy
          ? `Network access is denied — this pipeline ran without it because it also contained \`${blockedBy}\`; git, gh and hf keep the network only when run on their own (pipes into grep/head/sed/wc, a \`timeout N\` wrapper, a \`sleep N &&\` wait and a \`for …; do …; done\` loop all keep it). Run the git/gh/hf command as its own bash call.`
          : 'Network access is denied — a DNS or host error, a silent empty result, or an auth/proxy ' +
            'complaint from curl/git/npm is most likely the sandbox, not a wrong URL or a missing ' +
            'credential. ' +
            webRoute(opts.toolNames) +
            ' If the command genuinely needs the network, say so and ask the user to run it.',
    );
  }
  // `/bin/ps: Operation not permitted` is a path too, and already explained above, so the ps lines
  // are taken out before this test rather than the write check being skipped for the whole output.
  // The line says "a path it does not allow", not "outside the working directory": since #706 the
  // denied paths include `.git/config` and `.git/hooks`, which are INSIDE the working directory.
  const refused = opts.refusedWrite === undefined ? refusedWriteLine(output) : opts.refusedWrite;
  if (refused !== null) {
    // Past the payload head the model sees no refusal at all, so the line is quoted: without it the
    // model guesses which write failed or re-runs the whole command to find out.
    const quoted = output.includes(refused)
      ? ''
      : ` It was printed after the output shown above: \`${quoteDenial(refused)}\`.`;
    lines.push(
      'The sandbox refused a write to a path it does not allow — not a permissions problem, so do ' +
        'not reach for sudo or chmod.' +
        quoted +
        (isGitMetadataRefusal(refused)
          ? GIT_REPO_REFUSAL_NOTE
          : ' If the command must write there, say so and ask the user to run it.'),
    );
  }
  if (lines.length === 0) return '';
  return `\n\n(reika: this command ran in a local sandbox, so the failure above may be the sandbox rather than your command. ${lines.join(' ')} Writes are confined to the working directory, temp and cache dirs, and git's config and hooks are not writable even there.)`;
}
