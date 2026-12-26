import { describe, expect, it } from 'vitest';
import { parseEnvFile, setMissingEnv } from './envfile.js';

describe('parseEnvFile', () => {
  it.each([
    ['A=1', '1'],
    ['  export A = 1 ', '1'],
    ['A: 1', '1'],
    ['\uFEFFA=1', '1'],
    ['A=', ''],
    ['A=x=y', 'x=y'],
    ['A=a #b', 'a'],
    ['A="a#b" # c', 'a#b'],
    ['A=" x "', ' x '],
    ['A="x\\ny\\rz"', 'x\ny\rz'],
    ["A='x\\ny'", 'x\\ny'],
    ['A="x\ny"', 'x\ny'],
    ['A=`x"y\'z`', 'x"y\'z'],
    ['A=\'{"a":"b c"}\'', '{"a":"b c"}'],
    ['A={"a":"b c"}', '{"a":"b c"}'],
    ['A="a\\"b"', 'a\\"b'],
  ])('reads %j', (text, value) => {
    expect(parseEnvFile(text)).toEqual({ A: value });
  });

  it('skips comments and lines without a separator, and the last duplicate wins', () => {
    expect(parseEnvFile('# A=0\r\nnot a setting\r\nA=1\r\n\r\nB=2\r\nA=3\r\n')).toEqual({
      A: '3',
      B: '2',
    });
  });

  it('does not let an empty value or a stray quote take the next line', () => {
    expect(parseEnvFile('A=\nB=2')).toEqual({ A: '', B: '2' });
    expect(parseEnvFile('A="open\nB=2')).toEqual({ A: '"open', B: '2' });
    expect(parseEnvFile("A=it's\nB=2")).toEqual({ A: "it's", B: '2' });
  });
});

describe('setMissingEnv', () => {
  it('keeps a key that is already set, an empty one included', () => {
    const env: NodeJS.ProcessEnv = { A: 'shell', B: '' };
    setMissingEnv('A=file\nB=file\nC=file', env);
    expect(env).toEqual({ A: 'shell', B: '', C: 'file' });
  });
});
