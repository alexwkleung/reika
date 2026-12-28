import { describe, expect, it } from 'vitest';
import { FETCH_USAGE, SEARCH_USAGE, parseWebCliArgs } from './args.js';

describe('parseWebCliArgs', () => {
  it('leaves other command lines alone', () => {
    expect(parseWebCliArgs([])).toBeNull();
    expect(parseWebCliArgs(['web'])).toBeNull();
    expect(parseWebCliArgs(['-p', 'search for me'])).toBeNull();
    expect(parseWebCliArgs(['--mode', 'search'])).toBeNull();
  });

  it('takes a search query, quoted or as loose words', () => {
    expect(parseWebCliArgs(['search', 'cargo audit'])).toMatchObject({
      command: 'search',
      query: 'cargo audit',
      json: false,
      noWait: false,
    });
    expect(parseWebCliArgs(['search', 'cargo', 'audit'])).toMatchObject({ query: 'cargo audit' });
  });

  it('takes the search flags, before or after the query', () => {
    expect(parseWebCliArgs(['search', '--json', 'q', '--no-wait'])).toMatchObject({
      json: true,
      noWait: true,
      query: 'q',
    });
    expect(parseWebCliArgs(['search', 'q', '-h'])).toMatchObject({ help: true, query: 'q' });
  });

  it('refuses a search with no query, but not with --help', () => {
    expect(() => parseWebCliArgs(['search'])).toThrow(
      /a query is needed[\s\S]*usage: reika search/,
    );
    expect(() => parseWebCliArgs(['search', '   '])).toThrow(/a query is needed/);
    expect(parseWebCliArgs(['search', '--help'])).toMatchObject({ help: true });
    expect(SEARCH_USAGE).toContain('reika search <query>');
  });

  it('takes a fetch URL and its flags', () => {
    expect(parseWebCliArgs(['fetch', 'https://example.com/a'])).toMatchObject({
      command: 'fetch',
      url: 'https://example.com/a',
      json: false,
      allowPrivate: false,
    });
    expect(parseWebCliArgs(['fetch', '--json', 'http://localhost:3000/'])).toMatchObject({
      url: 'http://localhost:3000/',
      json: true,
      allowPrivate: false,
    });
    expect(parseWebCliArgs(['fetch', 'http://10.0.0.5/', '--allow-private'])).toMatchObject({
      allowPrivate: true,
    });
  });

  it('refuses a fetch with no URL, a bad scheme, or two URLs', () => {
    expect(() => parseWebCliArgs(['fetch'])).toThrow(/a URL is needed[\s\S]*usage: reika fetch/);
    expect(() => parseWebCliArgs(['fetch', 'example.com'])).toThrow(/not an http\(s\) URL/);
    expect(() => parseWebCliArgs(['fetch', 'ftp://example.com'])).toThrow(/not an http\(s\) URL/);
    expect(() => parseWebCliArgs(['fetch', 'https://a.test', 'https://b.test'])).toThrow(
      /unexpected argument https:\/\/b\.test/,
    );
    expect(parseWebCliArgs(['fetch', '-h'])).toMatchObject({ help: true });
    expect(FETCH_USAGE).toContain('reika fetch <url>');
  });

  it('refuses an unknown flag in either command', () => {
    expect(() => parseWebCliArgs(['search', 'q', '--max', '3'])).toThrow(
      /unexpected argument --max/,
    );
    expect(() => parseWebCliArgs(['fetch', 'https://a.test', '--raw'])).toThrow(
      /unexpected argument --raw/,
    );
  });
});
