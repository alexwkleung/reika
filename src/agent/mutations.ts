import { escapesProject, resolveUserPath } from '../tools/_paths.js';
import { writeTargets } from '../tools/_writetargets.js';
import type { ToolResult } from '../types.js';

// Tools whose whole purpose is mutation. They reset the repeat memory, since repo state may
// have changed, so a legitimate read-after-edit is never mistaken for a loop. Deliberately
// NOT including `bash`: it's used for read-only greps far more than mutation here, and letting
// it clear would wipe read-tracking between every interspersed `bash grep`.
export const MUTATING_TOOLS = new Set(['write', 'edit']);

// Whether a call is ABOUT to write to the working tree, asked before dispatch. `bash` counts when
// the command names files it will write — a model editing through `sed -i`, a heredoc, or `tee` is
// mutating the repo as surely as the edit tool is, and the loop's two done-gates exist to verify
// exactly that (#278). Best-effort for bash by construction: writeTargets sees the shapes a model
// reaches for and cannot see `npm run fix` or a script that writes wherever it likes. That is the
// right failure here — the only consumer is the typecheck baseline, which must be captured BEFORE
// the command runs and whose whole design is fail-open (no baseline = no gate). A miss costs one
// unverified turn; a false positive would cost a tsc run on a turn that never edited.
//
// Deliberately NOT folded into MUTATING_TOOLS itself: that set also resets the repeat memory in
// flagRepeatedCall, where bash is excluded on purpose (it runs read-only greps far more often than
// it mutates, and letting it clear would wipe read-tracking between interspersed `bash grep`s).
// Same question, different answers, so they stay separate predicates.
export function willMutate(name: string, args: Record<string, unknown>, cwd: string): boolean {
  if (MUTATING_TOOLS.has(name)) return true;
  if (name !== 'bash') return false;
  return writeTargets(String(args.command ?? ''), cwd).length > 0;
}

// Extensions tsc can read, so only an edit to one of these can move its diagnostics. An allowlist
// because the rest of the repo cannot: tsc resolves by recognized extension (+ `resolveJsonModule`
// for JSON, and tsconfig/package.json steer the program), so a docs/script/asset edit is inert by
// construction — an unlisted extension defaults to "don't check", never a needless tsc run. Wrong
// in the other direction (someone adds a loader/preprocessor whose sources tsc now reads): add the
// extension here and the gate covers it. JSON stays in whole since `resolveJsonModule` types an
// imported .json and tsconfig/package.json shape the program. Extensionless files are never read
// by tsc, so they stay out.
const TYPE_RELEVANT_EXTENSIONS = new Set([
  'ts',
  'tsx',
  'mts',
  'cts',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'json',
]);

function isTypeRelevantPath(path: string): boolean {
  const base = path.slice(path.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 && TYPE_RELEVANT_EXTENSIONS.has(base.slice(dot + 1).toLowerCase());
}

// The files a mutating call writes that could move tsc's output: the path for edit/write (a call
// with no path counts, as willMutate counts it), and the parsed write targets for bash. The
// baseline waits for the first call with one, so a turn that only edits docs/scripts/configs runs
// no tsc at all, and an inert edit ahead of a .ts edit leaves the baseline correct, since it
// changed no diagnostic. A file outside the project (another worktree) counts as inert too: the
// check runs the project's own tsc and tsconfig, so it would report a pass on a file it never read.
function typeRelevantTargets(name: string, args: Record<string, unknown>, cwd: string): string[] {
  if (MUTATING_TOOLS.has(name)) {
    const path = typeof args.path === 'string' ? args.path : '';
    if (path === '') return [path];
    return isTypeRelevantPath(path) && !escapesProject(cwd, resolveUserPath(cwd, path))
      ? [path]
      : [];
  }
  if (name !== 'bash') return [];
  return writeTargets(String(args.command ?? ''), cwd).filter(
    t => isTypeRelevantPath(t) && !escapesProject(cwd, t),
  );
}

export function mayAffectTypes(name: string, args: Record<string, unknown>, cwd: string): boolean {
  return typeRelevantTargets(name, args, cwd).length > 0;
}

// The file a mutating call anchors its tsconfig walk-up on. For edit/write that is the path it was
// given; for bash, the first file the command names, which is as good an anchor as any when one
// command touches several (they are resolved against the same cwd, so a monorepo command editing
// two packages picks one — the alternative, a tsconfig per target, would mean a baseline per
// config, and the gate's whole budget is one). Re-parses the command that `willMutate` already
// parsed; it runs at most once per turn (typecheckBaselineAttempted), on a pure string.
export function typecheckAnchor(
  name: string,
  args: Record<string, unknown>,
  cwd: string,
): string | undefined {
  return typeRelevantTargets(name, args, cwd)[0] || undefined;
}

// Whether a call DID change the working tree, asked after dispatch. Inside a repo `changes` is
// git-backed (tools/_treediff.ts), so for bash this is the accurate half of the pair and catches
// what writeTargets cannot — the formatter, the codegen script, `npm run fix`. edit/write keep
// their existing semantics: the ATTEMPT counts, failed or not, because a failed edit is what puts
// the turn in edit-recovery. Only bash has to have actually landed something, since "the model ran
// a command" is not evidence it edited anything.
export function didMutate(name: string, changes: ToolResult['changes']): boolean {
  if (MUTATING_TOOLS.has(name)) return true;
  return name === 'bash' && !!changes && changes.files.length > 0;
}
