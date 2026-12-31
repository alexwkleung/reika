// Which code fences hold a diagram. Apart from diagrams.ts, so asking does not load the parser.

// `raw` is the fence as written: one still streaming, or cut off, has no closing line and stays code.
export function isDiagramFence(lang: string | undefined, raw: string): boolean {
  if (!/^mermaid(?:\s|$)/i.test(lang?.trim() ?? '')) return false;
  const open = /^[ \t]*(`{3,}|~{3,})/.exec(raw)?.[1];
  const close = /\n[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(raw.trimEnd())?.[1];
  return !!open && !!close && close[0] === open[0] && close.length >= open.length;
}
