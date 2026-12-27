import { describe, expect, it } from 'vitest';
import { buildEditRecoveryLedger, buildAbsentGrounding } from './editrecovery.js';

describe('buildEditRecoveryLedger', () => {
  it('quotes the exact divergence and embeds the verbatim excerpt', () => {
    const ledger = buildEditRecoveryLedger({
      kind: 'diverged',
      path: 'src/a.css',
      divergentLine: 3,
      expected: 'color: blue;',
      actual: 'color: red;',
      excerpt: '    2│  font-size: 13px;\n    3│  color: red;',
    });
    expect(ledger).toContain('src/a.css');
    expect(ledger).toContain('line 3');
    expect(ledger).toContain('"color: blue;"'); // what the model expected
    expect(ledger).toContain('"color: red;"'); // what the file actually has
    expect(ledger).toContain('3│  color: red;'); // verbatim copyable bytes
    expect(ledger).toContain('character-for-character'); // the single instruction
    // Offers the honest out so a cornered model stops instead of retrying a wrong anchor.
    expect(ledger).toContain('stop');
  });

  it('returns empty for an absent failure (buildAbsentGrounding owns that path)', () => {
    expect(buildEditRecoveryLedger({ kind: 'absent', path: 'src/a.css' })).toBe('');
  });
});

describe('buildAbsentGrounding', () => {
  it('hands over the located region verbatim and forbids retrying from memory', () => {
    const g = buildAbsentGrounding({
      kind: 'absent',
      path: 'src/ui/App.tsx',
      at: 132,
      excerpt: '  132│  const [modelSelect, setModelSelect] = useState(null);',
    });
    expect(g).toContain('NOT applied');
    expect(g).toContain('src/ui/App.tsx');
    expect(g).toContain('not in your context'); // names the real cause
    expect(g).toContain('line 132');
    expect(g).toContain('132│  const [modelSelect'); // copyable bytes
    expect(g).toContain('character-for-character');
    // Forecloses the rationalization this failure reliably produces, which is what turns a
    // one-round correction into a spiral.
    expect(g).toMatch(/formatter/i);
  });

  it('says so plainly when no region could be located', () => {
    const g = buildAbsentGrounding({ kind: 'absent', path: 'src/ui/App.tsx' });
    expect(g).toContain('no region to show');
    expect(g).toContain('read src/ui/App.tsx');
    // No invented location, and no excerpt gutter.
    expect(g).not.toMatch(/line \d/);
    expect(g).not.toContain('│');
  });
});
