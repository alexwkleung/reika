import { describe, expect, it } from 'vitest';
import {
  expandingHeredocBodies,
  hasHeredocOperator,
  heredocSubstitutionMisparse,
  scanHeredocs,
  scanQuotes,
  stripHeredocs,
} from './_heredoc.js';

// The operator is a run of exactly two `<`, and both halves of this module have to agree on where
// it is — the guard is the conservative superset, so it may fire where the detector finds no
// delimiter, but it may never stay silent about a heredoc the detector recognized (#685).
describe('hasHeredocOperator', () => {
  it.each([
    'cat <<EOF',
    'cat << EOF',
    'cat <<-EOF',
    "cat <<'EOF'",
    'cat <<"EOF"',
    'cat <<\\EOF',
    "cat <<'A B'",
    'gh pr comment 5 -F - <<EOF\nbody\nEOF',
    'git apply - <<$DELIM\nbody\n$DELIM', // no delimiter form is recognized here: the guard covers it
  ])('fires on %s', cmd => {
    expect(hasHeredocOperator(cmd)).toBe(true);
  });

  it.each([
    "git grep -c '^<<<<<<<' FETCH_HEAD",
    "grep -n '<<<<<<<\\|>>>>>>>\\|=======' f",
    "cat <<< 'here-string'",
    "echo $'<<<<<<<<'",
    'grep -c "<<" f',
  ])('stays quiet on %s, which cannot open a heredoc', cmd => {
    expect(hasHeredocOperator(cmd)).toBe(false);
  });

  // The invariant the two questions have to hold, over the forms that actually open one: wherever
  // the detector finds a heredoc to cut, the guard says the mask is unsafe.
  it('fires wherever the detector reads a heredoc', () => {
    for (const cmd of [
      'cat <<EOF\nbody\nEOF',
      "cat <<'A B'\nbody\nA B",
      'cat <<\\EOF\nbody\nEOF',
      'cat <<-EOF\n\tbody\nEOF',
      "cat > x.ts <<'EOF'\nconst a = 1 > 0;\nEOF",
    ]) {
      expect(hasHeredocOperator(cmd)).toBe(true);
      expect(stripHeredocs(cmd)).not.toBe(cmd);
    }
  });
});

describe('stripHeredocs', () => {
  it('cuts the body of every delimiter form the shell accepts', () => {
    // The newline that ends the operator line survives the cut (the body is cut from the line after
    // it), which is why the survivors are `cat ` and `echo after` on separate lines.
    expect(stripHeredocs('cat <<EOF\nprose\nEOF\necho after')).toBe('cat \necho after');
    expect(stripHeredocs("cat <<'A B'\nprose\nA B\necho after")).toBe('cat \necho after');
    expect(stripHeredocs('cat <<\\EOF\nprose\nEOF\necho after')).toBe('cat \necho after');
    expect(stripHeredocs('cat <<-"EOF"\nprose\nEOF\necho after')).toBe('cat \necho after');
  });

  // `<<<` is a here-string: nothing follows it on later lines, so there is no body to cut, and the
  // `<<` inside it must not be read as an operator of its own.
  it('leaves a here-string alone', () => {
    expect(stripHeredocs("cat <<< 'x'\necho after")).toBe("cat <<< 'x'\necho after");
  });

  // The delimiter is a literal line, so its metacharacters are not pattern syntax: `E-O-F` is not
  // the terminator of a `<<'E.O.F'` body.
  it('takes a delimiter with regex metacharacters literally', () => {
    expect(stripHeredocs("cat <<'E.O.F'\nE-O-F is body\nE.O.F\necho after")).toBe(
      'cat \necho after',
    );
  });
});

// The complement of `stripHeredocs`, and the distinction is the delimiter's quoting: `<<'EOF'` pastes
// its body literally where `<<EOF` expands what is in it, and `<<\EOF` — which the shells measured
// paste too — is read as expanding anyway, for the reason `heredocDelimiter` gives.
describe('expandingHeredocBodies', () => {
  it('returns the bodies a quoted delimiter would have made literal', () => {
    expect(expandingHeredocBodies("git apply - <<'EOF'\n$(id)\nEOF")).toEqual([]);
    expect(expandingHeredocBodies('git apply - <<EOF\n$(id)\nEOF')).toEqual(['$(id)']);
    expect(expandingHeredocBodies('git apply - <<-"EOF"\n$(id)\nEOF')).toEqual([]);
  });

  // Both forms the detector used to read as prose. Which body expands is the delimiter's own
  // quoting, and the two widest forms disagree: `<<'A B'` pastes (measured on sh/bash/dash/zsh),
  // while `<<\EOF` — which all four also make literal, because the backslash quotes the delimiter —
  // is deliberately read as expanding anyway. See the comment on `heredocDelimiter`: the fail-closed
  // direction there is the network guarantee, and the cost is a local read losing an allow it did
  // not need.
  it('reads the quoted delimiter as literal, and the backslash-quoted one as expanding anyway', () => {
    expect(expandingHeredocBodies("git apply - <<'A B'\n$(id)\nA B")).toEqual([]);
    expect(expandingHeredocBodies('git apply - <<\\EOF\n$(id)\nEOF')).toEqual(['$(id)']);
  });

  it('takes both bodies when one heredoc is quoted and the next is not', () => {
    const cmd = "cat <<'EOF'\nliteral\nEOF\ngit apply - <<EOF\n$(id)\nEOF";
    expect(expandingHeredocBodies(cmd)).toEqual(['$(id)']);
  });

  it('does not re-read a body as a heredoc operator of its own', () => {
    // The inner `<<EOF` is inside the outer body, so it opens nothing — the bug a naive scan has.
    const cmd = 'git apply - <<EOF\nexample: cat <<EOF\nmore\ndone\nEOF';
    expect(expandingHeredocBodies(cmd)).toEqual(['example: cat <<EOF\nmore\ndone']);
  });

  it('swallows the rest of the command when the delimiter never closes, as the shell does', () => {
    expect(expandingHeredocBodies('git apply - <<EOF\n$(id)')).toEqual(['$(id)']);
    expect(expandingHeredocBodies('git apply - <<EOF')).toEqual([]);
  });
});

// Each of these is a shape a regex reader got wrong, checked against `/bin/sh` (bash 3.2) and bash 5.
// The direction matters more than the case: a body read too long hides the commands after it from
// the verb readers, which is a network allow or a skipped prompt; a body read too short only
// over-denies.
describe('scanHeredocs reads heredocs the way /bin/sh does', () => {
  it('splits the `<` run the way the shell does: `\\<<<EOF` is a literal `<` and a real heredoc', () => {
    const cmd = "cat \\<<<EOF\n'$(id)'\nEOF";
    expect(hasHeredocOperator(cmd)).toBe(true);
    expect(expandingHeredocBodies(cmd)).toEqual(["'$(id)'"]);
    // An escaped `<` on its own is no operator, and four or more is a syntax error read fail-closed.
    expect(hasHeredocOperator('cat \\<\\< x')).toBe(false);
    expect(scanHeredocs('cat <<<<<EOF\nx\nEOF').uncertain).toBe(true);
  });

  it('takes the whole delimiter word, with its quotes and backslashes removed', () => {
    expect(scanHeredocs('cat <<"EOF"x\nEOFx\nEOF').heredocs[0].delimiter).toBe('EOFx');
    expect(scanHeredocs("cat <<'EOF'x\nb\nEOFx").heredocs[0].delimiter).toBe('EOFx');
    expect(scanHeredocs('cat <<\\EOF"x"\nb\nEOFx').heredocs[0].delimiter).toBe('EOFx');
    expect(scanHeredocs('cat <<END-X\nb\nEND-X').heredocs[0].delimiter).toBe('END-X');
    expect(scanHeredocs('cat <<E"O"F\nb\nEOF').heredocs[0]).toMatchObject({
      delimiter: 'EOF',
      literal: true,
    });
    expect(stripHeredocs('cat <<"EOF"x\nEOF\nEOFx\necho after')).toBe('cat \necho after');
  });

  it('never reads a quoted or commented `<<` as an operator', () => {
    for (const cmd of [
      "git log --grep '<<EOF'\ncurl x\nEOF",
      'echo "see <<EOF"\ncurl x\nEOF',
      'echo hi # <<EOF\ncurl x\nEOF',
    ]) {
      expect(hasHeredocOperator(cmd)).toBe(false);
      expect(stripHeredocs(cmd)).toBe(cmd);
    }
    // Inside a `$(…)` the text is a command again, quotes around it or not.
    expect(hasHeredocOperator('x="$(cat <<EOF\nb\nEOF\n)"')).toBe(true);
  });

  it('ends a body only on a line that is exactly the delimiter', () => {
    // Leading or trailing blanks keep the line in the body…
    expect(stripHeredocs('cat <<EOF\n  EOF\nEOF \nbody\nEOF\necho after')).toBe('cat \necho after');
    // …except leading tabs, and only for `<<-`.
    expect(stripHeredocs('cat <<-EOF\n\tb\n\tEOF\necho after')).toBe('cat \necho after');
    expect(stripHeredocs('cat <<EOF\n\tEOF\nEOF\necho after')).toBe('cat \necho after');
  });

  // bash ends a heredoc at `EOF)` inside a substitution (zsh and dash do not, but `/bin/sh` is bash).
  it('closes a heredoc and its substitution together at `EOF)`', () => {
    expect(stripHeredocs('x="$(cat <<EOF\nhi\nEOF)"\necho after')).toBe(
      'x="$(cat \n)"\necho after',
    );
    expect(stripHeredocs('x=`cat <<EOF\nhi\nEOF`\ncurl x')).toBe('x=`cat \n`\ncurl x');
    // Only the closer of the substitution the heredoc is in: at the top level `EOF)` is body.
    expect(stripHeredocs('cat <<EOF\nEOF)\nEOF\necho after')).toBe('cat \necho after');
  });

  // The old cut ran from the operator to the body's end, taking the rest of the operator's line with
  // it: a command chained after a heredoc on the same line vanished from the verb read.
  it('keeps the rest of the operator line', () => {
    expect(stripHeredocs('gh issue view 1 -F - <<EOF && curl x\nbody\nEOF')).toBe(
      'gh issue view 1 -F -  && curl x\n',
    );
    expect(stripHeredocs('cat <<EOF > out.md\nbody\nEOF')).toBe('cat  > out.md\n');
  });

  it('reads two heredocs on one line in order', () => {
    expect(stripHeredocs('cat <<A <<B\na\nA\nb\nB\necho after')).toBe('cat  \necho after');
  });

  // A `<<` in arithmetic is a shift, but `$((` can also open a subshell in a `$(`, so the lexer says
  // it cannot tell rather than guessing — and every reader then fails closed.
  it('fails closed on a `<<` it cannot place', () => {
    const cmd = 'echo $((1<<2))\ncurl x';
    expect(hasHeredocOperator(cmd)).toBe(true);
    expect(stripHeredocs(cmd)).toBe(cmd);
    expect(expandingHeredocBodies(cmd)).toEqual([cmd]);
  });
});

// The bash 3.2 pre-scan question (#446): does the closer that scan picks for a `$(…)` holding a
// heredoc differ from the closer the real parse picks? Every cell below was measured against
// /bin/sh (3.2.57) directly, which is the only authority for it — the flagged ones are the ones
// that came back mangled or with `unexpected EOF while looking for matching`.
describe('heredocSubstitutionMisparse', () => {
  const body = (lines: string[], delimiter = 'EOF') =>
    `echo "$(cat <<'${delimiter}'\n${lines.join('\n')}\n${delimiter}\n)"`;

  it('fires on the paren the bogus quote hides, and on the unpaired apostrophe', () => {
    // PR #1318's shape, word for word: `round's` opens the scan's "quote", the `(` of `(the chip`
    // is swallowed, and the `)` of `hold).` closes the substitution — the rest of the body then
    // parses as shell, its backticks run, and the command still exits 0.
    expect(
      heredocSubstitutionMisparse(
        body([
          "With no tok/s chip a round's numbers flip which line is shorter.",
          "- **`restick`** holds (the cache chip coming or going, `#948`'s row hold).",
        ]),
      ),
    ).toBe(true);
    // An odd apostrophe leaves the scan with no closer at all: `unexpected EOF while looking for
    // matching`, exit 2.
    expect(heredocSubstitutionMisparse(body(["it's an apostrophe", 'plain prose.']))).toBe(true);
    // A paren that pairs outside the body's quote region moves the balance the same way.
    expect(heredocSubstitutionMisparse(body(["a round's (numbers", "`#948`'s hold)."]))).toBe(true);
    expect(heredocSubstitutionMisparse(body(['see (the chip', 'nothing else.']))).toBe(true);
    expect(heredocSubstitutionMisparse(body(['see the chip)', 'nothing else.']))).toBe(true);
  });

  it('stays quiet on the bodies that happen to survive, which is most of them', () => {
    // The paren closed before the apostrophe, and after it, both parse: only the hidden one is read
    // across. This is the coin-flip half of the bug, and refusing the survivors would cost a round
    // on every ordinary PR body.
    expect(heredocSubstitutionMisparse(body(["a round's numbers", "(chip) `#948`'s hold."]))).toBe(
      false,
    );
    expect(heredocSubstitutionMisparse(body(["a round's numbers", "`#948`'s (chip)."]))).toBe(
      false,
    );
    expect(
      heredocSubstitutionMisparse(body(["a round's numbers", "no paren `#948`'s hold."])),
    ).toBe(false);
    expect(heredocSubstitutionMisparse(body(["it's and that's", 'plain prose.']))).toBe(false);
    expect(heredocSubstitutionMisparse(body(["it's", "that's"]))).toBe(false);
    expect(heredocSubstitutionMisparse(body(['no quotes at all', '`echo HI` only.']))).toBe(false);
    expect(heredocSubstitutionMisparse(body(['see `(x)` here', 'plain.']))).toBe(false);
  });

  it("reads the scan's narrower comment and backtick rules, which were measured", () => {
    // `#` opens a comment in that scan only after whitespace: `(#521)` keeps its parens and
    // `( #521)` loses one. Reading it with the parser's rule (`WORD_END_RE`, which holds `(`) would
    // stop every body that cites an issue inside parentheses — `(#365)` is in most PR bodies here.
    expect(heredocSubstitutionMisparse(body(['docs (#521)', 'plain.']))).toBe(false);
    expect(heredocSubstitutionMisparse(body(['docs ( #521)', 'plain.']))).toBe(true);
    // A backtick region is skipped whole, counting no paren and reading no quote inside it, so
    // `` `(x` `` is fine and only an unpaired backtick breaks the scan.
    expect(heredocSubstitutionMisparse(body(['a `(x` b', 'plain.']))).toBe(false);
    expect(heredocSubstitutionMisparse(body(['a `)x` b', 'plain.']))).toBe(false);
    expect(heredocSubstitutionMisparse(body(['a ` b', 'plain.']))).toBe(true);
  });

  it('says nothing where there is no heredoc inside a substitution to mis-read', () => {
    // Outside a `$(…)` the body is a heredoc on every shell, bash 3.2 included.
    expect(heredocSubstitutionMisparse("git commit -F - <<'EOF'\nit's (a) body\nEOF")).toBe(false);
    expect(heredocSubstitutionMisparse('gh pr create --body-file /tmp/body.md')).toBe(false);
    // A here-string is not a heredoc: the `<` after `<<` is the third one, not a marker.
    expect(heredocSubstitutionMisparse('x=$(cat <<< "it\'s")')).toBe(false);
    // The delimiter form does not change the scan's reading, so the same body is caught under all
    // three spellings a model writes.
    for (const delim of ['EOF', 'MSG']) {
      expect(heredocSubstitutionMisparse(body(["it's", 'prose'], delim))).toBe(true);
    }
    expect(heredocSubstitutionMisparse('echo "$(cat <<EOF\nit\'s\nEOF\n)"')).toBe(true);
  });

  it('stays quiet when the walk itself cannot place the body', () => {
    // `uncertain` is the walk saying it could not follow the parse, so there is no second reading to
    // hold against it. A stop on a guess is a round the command may not have deserved.
    expect(heredocSubstitutionMisparse('echo $((1<<2)) && echo "$(cat <<EOF\nit\'s\nEOF\n)"')).toBe(
      false,
    );
  });

  it('asks only what the pre-scan reads: a `$(…)`, from its own `(`, never a backtick region', () => {
    // The scan for a closing backtick skips its region whole, quotes and all — measured, a heredoc
    // inside backticks prints `it's` intact — so there is no second reading to hold against it.
    expect(heredocSubstitutionMisparse('echo "`cat <<\'EOF\'\nplain\nEOF\n`"')).toBe(false);
    expect(heredocSubstitutionMisparse("echo \"`cat <<'EOF'\nit's\nEOF\n`\"")).toBe(false);
    // A `$(…)` inside backticks has a pre-scan of its own, and it begins at that `(`: so the plain
    // one parses and the apostrophe one is the exit-2 shape again (the substitution comes back
    // empty, its error on stderr).
    expect(heredocSubstitutionMisparse('echo "`cat "$(cat <<\'EOF\'\nplain\nEOF\n)"`"')).toBe(
      false,
    );
    expect(heredocSubstitutionMisparse('echo "`cat "$(cat <<\'EOF\'\nit\'s\nEOF\n)"`"')).toBe(true);
    // The same from the other side: an earlier heredoc's body is behind the parser by the time the
    // `$(…)` is reached, so its apostrophe — or a stray backtick — is not in front of that scan.
    // Both commands print both bodies under /bin/sh.
    expect(
      heredocSubstitutionMisparse("cat <<'A'\nit's (x)\nA\necho \"$(cat <<'EOF'\nplain\nEOF\n)\""),
    ).toBe(false);
    expect(
      heredocSubstitutionMisparse(
        "cat <<'A'\nuse `code` and a stray ` here\nA\necho \"$(cat <<'EOF'\nplain\nEOF\n)\"",
      ),
    ).toBe(false);
  });
});

// The same walk's quoting regions, which `_readonly.ts`'s two masks are built from (#695). Only the
// spans matter here — what each mask blanks with them is `_readonly.test.ts`'s question.
describe('scanQuotes', () => {
  it('reports each quoting form with its kind and its exact range', () => {
    const cmd = "cat 'a;b' \"c;d\" $'e;f'";
    const spans = scanQuotes(cmd).spans.map(s => [s.kind, cmd.slice(s.start, s.end)]);
    expect(spans).toEqual([
      ['single', "'a;b'"],
      ['double', '"c;d"'],
      ['ansi', "$'e;f'"],
    ]);
  });

  // Nesting is the reason this is one span list and not two: a `'…'` inside a `$(…)` inside a `"…"`
  // is quoted data (the single-quote mask blanks it) while the `"…"` around it is not (that mask
  // leaves it, because a `$(…)` runs there).
  it('reports a nested region as its own span', () => {
    const cmd = 'echo "$(grep \'x;y\' f)"';
    const spans = scanQuotes(cmd).spans.map(s => [s.kind, cmd.slice(s.start, s.end)]);
    expect(spans).toEqual([
      ['single', "'x;y'"],
      ['double', '"$(grep \'x;y\' f)"'],
    ]);
  });

  // An escaped quote opens nothing, and `$'…'` is the one single-quoted form a backslash escapes in.
  it("follows backslash escapes outside and inside `$'…'`", () => {
    const escaped = 'cat f \\"; touch pwned \\"';
    expect(scanQuotes(escaped).spans).toEqual([]);
    expect(scanQuotes("echo $'a\\' ; touch pwned'").spans).toHaveLength(1);
    expect(scanQuotes("echo $'a\\' ; touch pwned'").spans[0].kind).toBe('ansi');
  });

  // dash has no `$'…'` and closes it at the first `'`, so an escaped quote inside one splits the two
  // shells' readings: `; touch PWNED` is data to bash and a command to dash (#696 review).
  it("is uncertain about a `$'…'` that bash and dash close at different quotes", () => {
    const split = "echo $'a\\' ; touch PWNED; echo 'x\\'";
    expect(scanQuotes(split).uncertain).toBe(true);
    expect(scanHeredocs(split).uncertain).toBe(true);
    expect(scanQuotes("echo $'a\\\\\\'b' ; cat f").uncertain).toBe(true);
    expect(scanQuotes("echo $'a\\\\b' ; cat f").uncertain).toBe(false);
    // Escapes that leave the first `'` where both shells close agree, and stay certain.
    expect(scanQuotes("echo $'a;b'").uncertain).toBe(false);
    expect(scanQuotes("echo $'a\\nb\\\\'").uncertain).toBe(false);
  });

  // Not quote-parsed by the shell, so a quote in either is a character rather than an opener.
  it('records nothing inside a comment or a heredoc body', () => {
    expect(scanQuotes("echo hi # don't\ncat 'a;b' f").spans).toHaveLength(1);
    const heredoc = "cat <<'EOF'\nit's\nEOF\ncat 'a;b' f";
    expect(scanQuotes(heredoc).spans.map(s => heredoc.slice(s.start, s.end))).toEqual(["'a;b'"]);
  });

  it('is uncertain only about a quote it could not close', () => {
    expect(scanQuotes("cat 'a;b' f").uncertain).toBe(false);
    expect(scanQuotes('cat "; touch PWNED').uncertain).toBe(true);
    expect(scanQuotes("echo don't").uncertain).toBe(true);
    expect(scanQuotes("echo $'never closed").uncertain).toBe(true);
    // A `<<` the heredoc half cannot place says nothing about quoting, and must not refuse the mask.
    expect(scanHeredocs('echo $((1<<2))').uncertain).toBe(true);
    expect(scanQuotes('echo $((1<<2))').uncertain).toBe(false);
  });
});
