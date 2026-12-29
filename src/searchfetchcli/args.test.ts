import { describe, expect, it } from 'vitest';
import { FETCH_USAGE, SEARCH_USAGE, parseSearchFetchCliArgs } from './args.js';

describe('parseSearchFetchCliArgs', () => {
  it('leaves other command lines alone', () => {
    expect(parseSearchFetchCliArgs([])).toBeNull();
    expect(parseSearchFetchCliArgs(['web'])).toBeNull();
    expect(parseSearchFetchCliArgs(['-p', 'search for me'])).toBeNull();
    expect(parseSearchFetchCliArgs(['--mode', 'search'])).toBeNull();
  });

  it('takes a search query, quoted or as loose words', () => {
    expect(parseSearchFetchCliArgs(['search', 'cargo audit'])).toMatchObject({
      command: 'search',
      query: 'cargo audit',
      json: false,
      noWait: false,
    });
    expect(parseSearchFetchCliArgs(['search', 'cargo', 'audit'])).toMatchObject({
      query: 'cargo audit',
    });
  });

  it('takes the search flags, before or after the query', () => {
    expect(parseSearchFetchCliArgs(['search', '--json', 'q', '--no-wait'])).toMatchObject({
      json: true,
      noWait: true,
      query: 'q',
    });
    expect(parseSearchFetchCliArgs(['search', 'q', '-h'])).toMatchObject({
      help: true,
      query: 'q',
    });
  });

  it('refuses a search with no query, but not with --help', () => {
    expect(() => parseSearchFetchCliArgs(['search'])).toThrow(
      /a query is needed[\s\S]*usage: reika search/,
    );
    expect(() => parseSearchFetchCliArgs(['search', '   '])).toThrow(/a query is needed/);
    expect(parseSearchFetchCliArgs(['search', '--help'])).toMatchObject({ help: true });
    expect(SEARCH_USAGE).toContain('reika search <query>');
  });

  it('takes a fetch URL and its flags', () => {
    expect(parseSearchFetchCliArgs(['fetch', 'https://example.com/a'])).toMatchObject({
      command: 'fetch',
      url: 'https://example.com/a',
      json: false,
      allowPrivate: false,
    });
    expect(parseSearchFetchCliArgs(['fetch', '--json', 'http://localhost:3000/'])).toMatchObject({
      url: 'http://localhost:3000/',
      json: true,
      allowPrivate: false,
    });
    expect(parseSearchFetchCliArgs(['fetch', 'http://10.0.0.5/', '--allow-private'])).toMatchObject(
      {
        allowPrivate: true,
      },
    );
  });

  it('refuses a fetch with no URL, a bad scheme, or two URLs', () => {
    expect(() => parseSearchFetchCliArgs(['fetch'])).toThrow(
      /a URL is needed[\s\S]*usage: reika fetch/,
    );
    expect(() => parseSearchFetchCliArgs(['fetch', 'example.com'])).toThrow(/not an http\(s\) URL/);
    expect(() => parseSearchFetchCliArgs(['fetch', 'ftp://example.com'])).toThrow(
      /not an http\(s\) URL/,
    );
    expect(() => parseSearchFetchCliArgs(['fetch', 'https://a.test', 'https://b.test'])).toThrow(
      /unexpected argument https:\/\/b\.test/,
    );
    expect(parseSearchFetchCliArgs(['fetch', '-h'])).toMatchObject({ help: true });
    expect(FETCH_USAGE).toContain('reika fetch <url>');
  });

  it('refuses an unknown flag in either command', () => {
    expect(() => parseSearchFetchCliArgs(['search', 'q', '--max', '3'])).toThrow(
      /unexpected argument --max/,
    );
    expect(() => parseSearchFetchCliArgs(['fetch', 'https://a.test', '--raw'])).toThrow(
      /unexpected argument --raw/,
    );
  });
});
