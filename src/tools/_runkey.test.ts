import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { commandRunKey } from './_runkey.js';

const same = (a: string, b: string, cwd?: string): boolean =>
  commandRunKey(a, cwd) === commandRunKey(b, cwd);

describe('commandRunKey', () => {
  it('unifies one run written with an output wrapper, a cwd cd, or another manager', () => {
    const cwd = '/repo';
    // The table from #1519: everything but the arguments row is the same run.
    expect(same('npm test', 'npm test')).toBe(true);
    expect(same('npm test', 'npm  test ')).toBe(true);
    expect(same('npm test', 'npm test 2>&1 | tail -20')).toBe(true);
    expect(same('npm test', 'npm test -- src/a.test.ts')).toBe(false);
    expect(same('npm test', 'cd /repo && npm test', cwd)).toBe(true);
    expect(same('npm test', 'pnpm test')).toBe(true);
    // What `npm test` runs is in package.json, which no command text can tell.
    expect(same('npm test', 'npx vitest run')).toBe(false);
  });

  it('drops only a trailing display stage and only the redirects that do not change the run', () => {
    expect(commandRunKey('npm test 2>&1 | tail -20')).toBe(commandRunKey('npm test'));
    expect(commandRunKey('sh test.sh | cat')).toBe(commandRunKey('sh test.sh'));
    expect(commandRunKey('npm test 2>&1 | tail -20 | cat')).toBe(commandRunKey('npm test'));
    expect(commandRunKey('npm test > /dev/null 2>&1')).toBe(commandRunKey('npm test'));
    // A stage that does work of its own, a redirect the run depends on, and a job after the pipe
    // are all part of the command.
    expect(commandRunKey('npm test | tee out.log')).not.toBe(commandRunKey('npm test'));
    expect(commandRunKey('npm test > out.log')).not.toBe(commandRunKey('npm test'));
    expect(commandRunKey('npm test | tail -20 && echo done')).not.toBe(commandRunKey('npm test'));
    // A display command that writes a file leaves something behind, so it is part of the run too.
    for (const stage of ['tail -20 > out.log', 'sort -o out.log', 'sort --output=out.log']) {
      expect(same(`npm test | ${stage}`, 'npm test')).toBe(false);
    }
    for (const stage of ['head -5', 'grep -E "FAIL|Error"', 'sort', 'uniq -c', 'wc -l', 'tr a b']) {
      expect(same(`npm test 2>&1 | ${stage}`, 'npm test')).toBe(true);
    }
    expect(same('npm test 2>/dev/null | tail -5 2>&1', 'npm test')).toBe(true);
    // Digits touching a word are the word's: this runs the script `test2`.
    expect(same('npm run test2>/dev/null', 'npm test')).toBe(false);
    expect(same('npm run test2>/dev/null', 'npm run test2')).toBe(true);
    // `cat`/`grep`/`sort` as the FIRST stage runs them; only a stage after a pipe is a filter.
    expect(commandRunKey('cat f | tail')).toBe('cat f');
    expect(commandRunKey('grep -r pat .')).toBe('grep -r pat .');
    // A quoted `|` is data, not a wrapper.
    expect(commandRunKey(`sh test.sh "--filter|tail"`)).toBe('sh test.sh "--filter|tail"');
    // A `|` inside `$(…)` or backticks belongs to the inner command, never to this pipeline.
    expect(commandRunKey('echo $(ls | tail -1)')).toBe('echo $(ls | tail -1)');
    expect(commandRunKey('echo `ls | tail -1`')).toBe('echo `ls | tail -1`');
    expect(commandRunKey('echo $(ls | tail -1) | tail -5')).toBe('echo $(ls | tail -1)');
    expect(commandRunKey('echo $(ls | tail -1)')).not.toBe(commandRunKey('echo $(ls | head -1)'));
  });

  it('drops a `cd <cwd> &&` prefix only when the directory is the project cwd', () => {
    expect(commandRunKey('cd /repo && npm test', '/repo')).toBe(commandRunKey('npm test', '/repo'));
    const home = join(homedir(), 'repo');
    expect(commandRunKey('cd ~/repo; npm test', home)).toBe(commandRunKey('npm test', home));
    for (const c of ['cd web && npm test', 'cd /other && npm test', 'cd /repo && cd /other && x']) {
      expect(commandRunKey(c, '/repo')).not.toBe(commandRunKey('npm test', '/repo'));
    }
    // Without a cwd the directory cannot be read, so the prefix stays.
    expect(commandRunKey('cd /repo && npm test')).not.toBe(commandRunKey('npm test'));
  });

  it('unifies the package managers spelling of one script, and nothing more', () => {
    for (const c of [
      'npm test',
      'npm run test',
      'pnpm test',
      'pnpm run test',
      'yarn test',
      'yarn run test',
      'bun test',
      'bun run test',
    ]) {
      expect(commandRunKey(c)).toBe(commandRunKey('npm test'));
    }
    expect(same('npm test', 'npm run test:unit')).toBe(false);
    expect(same('npm test', 'npm test -- --runInBand')).toBe(false);
    expect(same('npm run test -- src/a.test.ts', 'pnpm test -- src/a.test.ts')).toBe(true);
    expect(same('npm run build', 'pnpm run build')).toBe(true);
    // The manager's own commands are not the scripts that share their name, nor each other's.
    for (const [a, b] of [
      ['npm run ci', 'npm ci'],
      ['npm run publish', 'npm publish'],
      ['npm run build', 'bun build'],
      ['npm install', 'pnpm install'],
      ['npm run -r test', 'pnpm run -r test'],
    ] as const) {
      expect(same(a, b)).toBe(false);
    }
    // Bare `npm` (installs on yarn) and a bare `npm run` are not script runs.
    expect(commandRunKey('yarn')).toBe('yarn');
    expect(commandRunKey('npm run')).toBe('npm run');
  });

  it('falls back to whitespace only when the shell walk cannot read the command', () => {
    expect(commandRunKey(`npm test "unclosed | tail`)).toBe(`npm test "unclosed | tail`);
    expect(commandRunKey('')).toBe('');
    expect(commandRunKey('  npm   test  ')).toBe(commandRunKey('npm test'));
  });
});
