import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.REIKA_AGE_RAN_SUMMARY = '1';
});

const { commandSource } = await import('./_commandsource.js');
const { resetSpillDir } = await import('./_spill.js');

const BODY = 'export const row = [1, 2, 3];\n'.repeat(20);

afterEach(() => {
  delete process.env.REIKA_SPILL;
  resetSpillDir();
});

describe('commandSource', () => {
  it('points at the one project file a heredoc wrote', async () => {
    const cmd = `cat > src/gen.ts <<'EOF'\n${BODY}EOF`;
    expect(await commandSource(cmd, '/repo')).toEqual({ kind: 'file', path: 'src/gen.ts' });
  });

  it('follows a leading cd to the file', async () => {
    const cmd = `cd src && cat > gen.ts <<'EOF'\n${BODY}EOF`;
    expect(await commandSource(cmd, '/repo')).toEqual({ kind: 'file', path: 'src/gen.ts' });
  });

  it('saves a command with no single project file to the spill dir', async () => {
    for (const cmd of [
      `python3 - <<'EOF'\n${BODY}EOF`,
      `cat > /tmp/x.py <<'EOF'\n${BODY}EOF`,
      `cat > a.ts <<'EOF'\n${BODY}EOF\ncat > b.ts <<'EOF'\n${BODY}EOF`,
    ]) {
      const source = await commandSource(cmd, '/repo');
      expect(source?.kind).toBe('spill');
      expect(readFileSync(source!.path, 'utf8')).toBe(cmd);
    }
  });

  it('points at nothing for a short command, or with spill off and no file', async () => {
    expect(await commandSource('npm test', '/repo')).toBeNull();
    process.env.REIKA_SPILL = '0';
    expect(await commandSource(`python3 - <<'EOF'\n${BODY}EOF`, '/repo')).toBeNull();
  });
});
