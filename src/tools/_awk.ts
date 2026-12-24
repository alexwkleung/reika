// Whether an awk program only selects lines and prints them (`{print $1" ("$4")"}`,
// `$2 == "fail" {print $1}`, `NR>10 && /x/`). An ALLOWLIST of tokens, never a scan for writes:
// `system`, `getline`, a pipe, a redirect, an assignment and every other name have no token here, so
// a program holding one does not read as this shape. A form it does not know is a false deny.
const STRING = String.raw`"(?:[^"\\\n]|\\.)*"`;
const FIELD = String.raw`\$(?:\d+|NF\b|\(NF-\d+\))`;
const VALUE = String.raw`(?:NR|NF|FNR|FS|OFS)\b|\d+(?:\.\d+)?(?![\w.])`;
// A bracket list may not hold `/`, `[` or an opening `]`: awks disagree on where those end the regex,
// and a regex that ends elsewhere turns the text after it into a program nobody read.
const REGEX = String.raw`\/(?:[^/\\\n[]|\\.|\[(?!\^?\])[^\]/\\\n[]+\])+\/`;

const PATTERN_TOKEN = new RegExp(
  String.raw`\s*(?:(${STRING}|${FIELD}|${VALUE})|(${REGEX})|(&&|\|\||==|!=|<=|>=|!~|[<>~!(),])|(\{))`,
  'y',
);
// `>` and `|` are absent: after `print` they name a file or a command.
const ACTION_TOKEN = new RegExp(
  String.raw`\s*(?:(printf?\b)|${STRING}|${FIELD}|${VALUE}|[,()]|(;)|(\}))`,
  'y',
);

export function awkProgramOnlyPrints(program: string): boolean {
  const text = program.trim();
  if (!text) return false;
  let pos = 0;
  let inAction = false;
  let statementStart = true;
  // A `/` after a value is a division, so a regex is read only where a value cannot have ended.
  let afterValue = false;
  while (pos < text.length) {
    const token = inAction ? ACTION_TOKEN : PATTERN_TOKEN;
    token.lastIndex = pos;
    const m = token.exec(text);
    if (!m) return false;
    pos = token.lastIndex;
    if (inAction) {
      const [, print, semicolon, close] = m;
      if (close) {
        inAction = false;
        afterValue = false;
      } else if (semicolon) {
        statementStart = true;
      } else {
        if (statementStart !== !!print) return false;
        statementStart = false;
      }
    } else {
      const [whole, value, regex, , open] = m;
      if (regex && afterValue) return false;
      afterValue = !!value || !!regex || whole.trim() === ')';
      if (open) {
        inAction = true;
        statementStart = true;
      }
    }
  }
  return !inAction;
}
