import { describe, expect, it } from 'vitest';
import { toRustPattern } from './_rustregex.js';

describe('toRustPattern', () => {
  it('spells the ASCII shorthands out, in and out of a class', () => {
    expect(toRustPattern('\\bfoo\\w+\\d')).toBe('(?-u:\\b)foo[0-9A-Za-z_]+[0-9]');
    expect(toRustPattern('[\\w.-]')).toBe('[0-9A-Za-z_.-]');
    expect(toRustPattern('[^\\W]')).toBe('[^[^0-9A-Za-z_]]');
  });

  it('leaves an escaped backslash as the literal it is', () => {
    expect(toRustPattern('\\\\w')).toBe('\\\\w');
  });

  it('escapes what only Rust reads as syntax', () => {
    expect(toRustPattern('[[a&&b~]')).toBe('[\\[a\\&\\&b\\~]');
    expect(toRustPattern('interface Foo {')).toBe('interface Foo \\{');
    expect(toRustPattern('a{,3}')).toBe('a\\{,3\\}');
    expect(toRustPattern('a{2,3}')).toBe('a{2,3}');
    expect(toRustPattern('[\\<]')).toBe('[<]');
  });

  it('declines what has no exact spelling', () => {
    for (const p of [
      '\\Ax',
      'x\\z',
      '(a)\\1',
      '[\\b]',
      '[]',
      '[^]a',
      '[+--]',
      '[\\w-a]',
      '\\u{41}',
    ])
      expect(toRustPattern(p), p).toBeNull();
  });
});
