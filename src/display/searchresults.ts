// How a web search's result list is drawn under its `↳ Searched …` row: one row per result, the
// address without `https://` (the default scheme says nothing; `http://` is kept, since an
// unencrypted result is worth seeing). The fragment is dropped, the query kept, since a result's
// query string is often what tells two pages on one site apart.
export function resultLabel(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  const scheme = parsed.protocol === 'https:' ? '' : `${parsed.protocol}//`;
  const path = parsed.pathname === '/' ? '' : parsed.pathname;
  return `${scheme}${parsed.host}${path}${parsed.search}`;
}

// Fit a label to `max` cells, cutting the path and never the host: the host is what a result is
// judged by. A cut ends in `…`, so a shortened address never reads as a real one. `width` is the
// caller's cell measure (the TUI wraps by string-width); the default counts code points.
export function fitResultLabel(
  label: string,
  max: number,
  width: (s: string) => number = s => [...s].length,
): string {
  if (width(label) <= max) return label;
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(label)?.[0].length ?? 0;
  const slash = label.indexOf('/', scheme);
  const head = slash > 0 ? label.slice(0, slash) : '';
  // The host plus one character of path and the ellipsis, or the cut falls inside the host.
  const keep = head && width(head) + 2 <= max ? head : '';
  let out = keep;
  for (const ch of [...label.slice(keep.length)]) {
    if (width(out + ch + '…') > max) break;
    out += ch;
  }
  return out + '…';
}
