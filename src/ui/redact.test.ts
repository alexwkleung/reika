import { describe, expect, it } from 'vitest';
import { redactSecrets } from './redact.js';

describe('redactSecrets', () => {
  it('redacts an electron-builder identityName phrase', () => {
    expect(redactSecrets('identityName=Developer ID Application: Jane Dev (AB12CD34EF)')).toBe(
      'identityName=<redacted>',
    );
  });

  it('redacts a quoted signing identity from `security find-identity`', () => {
    expect(
      redactSecrets(
        '  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Developer ID Application: Jane Dev (AB12CD34EF)"',
      ),
    ).toBe('  1) <redacted> "<redacted>"');
  });

  it('redacts identityHash but leaves a bare git SHA untouched', () => {
    expect(redactSecrets('identityHash=0123456789ABCDEF0123456789ABCDEF01234567')).toBe(
      'identityHash=<redacted>',
    );
    // A bare 40-hex token with no signing context must survive.
    const sha = 'abc1234' + '0'.repeat(33);
    expect(redactSecrets(`HEAD is now at ${sha} fix build`)).toBe(
      `HEAD is now at ${sha} fix build`,
    );
  });

  it('redacts an Apple app-specific password', () => {
    expect(redactSecrets('using password abcd-efgh-ijkl-mnop for notarytool')).toBe(
      'using password <redacted> for notarytool',
    );
  });

  it('redacts notarization key=value fields', () => {
    expect(redactSecrets('appleId=dev@example.com teamId=AB12CD34EF')).toBe(
      'appleId=<redacted> teamId=<redacted>',
    );
  });

  it('redacts notarization CLI flags in both = and space forms', () => {
    expect(redactSecrets('xcrun notarytool --apple-id dev@example.com --team-id=AB12CD34EF')).toBe(
      'xcrun notarytool --apple-id <redacted> --team-id=<redacted>',
    );
  });

  it("redacts the bare identity= field in electron-builder's signing line", () => {
    expect(
      redactSecrets(
        'signing file=App.app platform=darwin type=distribution identity=ABC123DEF456 provisioningProfile=none',
      ),
    ).toBe(
      'signing file=App.app platform=darwin type=distribution identity=<redacted> provisioningProfile=none',
    );
  });

  it('redacts a provisioningProfile value but leaves null visible', () => {
    expect(redactSecrets('provisioningProfile=MyApp_Dev.provisionprofile')).toBe(
      'provisioningProfile=<redacted>',
    );
    expect(redactSecrets('provisioningProfile=null')).toBe('provisioningProfile=null');
    expect(redactSecrets('provisioningProfile=none')).toBe('provisioningProfile=none');
  });

  it('leaves ordinary build output untouched', () => {
    const s = 'Building App.app … done in 12.3s';
    expect(redactSecrets(s)).toBe(s);
  });

  it('redacts credential-named variables in .env and `env` output', () => {
    expect(
      redactSecrets(
        [
          'REIKA_GO_API_KEY=ab_0123456789abcdef',
          'export GH_TOKEN="0123456789abcdef"',
          'AWS_SECRET_ACCESS_KEY=abc/DEF+0123456789',
          'DB_PASSWORD=hunter2hunter2',
        ].join('\n'),
      ),
    ).toBe(
      [
        'REIKA_GO_API_KEY=<redacted>',
        'export GH_TOKEN="<redacted>"',
        'AWS_SECRET_ACCESS_KEY=<redacted>',
        'DB_PASSWORD=<redacted>',
      ].join('\n'),
    );
  });

  it('leaves placeholders, references and lookalike names visible', () => {
    for (const s of [
      'REIKA_API_KEY=no-key',
      'OPENAI_API_KEY=your-api-key-here',
      'API_KEY=$OTHER_KEY_2',
      'API_KEY=process.env.API_KEY',
      'REIKA_MAX_TOKENS=1280000000',
      'const token = readToken(12345678);',
      'task-sk-list and sk-something-ordinary-in-prose',
    ])
      expect(redactSecrets(s)).toBe(s);
  });

  // Assembled here so no token-shaped string is committed for a secret scanner to find.
  it('redacts issuer-prefixed tokens and bearer headers anywhere in a line', () => {
    const body = 'a1B2c3D4e5'.repeat(4);
    for (const prefix of ['ghp_', 'github_pat_', 'hf_', 'sk-proj-', 'xoxb-'])
      expect(redactSecrets(`"key": "${prefix}${body}",`)).toBe('"key": "<redacted>",');
    expect(redactSecrets(`AKIA${'A1B2'.repeat(4)}`)).toBe('<redacted>');
    expect(redactSecrets('-H "Authorization: Bearer abc.def-123"')).toBe(
      '-H "Authorization: Bearer <redacted>"',
    );
  });
});
