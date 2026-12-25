import { describe, expect, it } from 'vitest';
import { awkProgramOnlyPrints } from './_awk.js';

describe('awkProgramOnlyPrints', () => {
  it.each([
    '{print $1" ("$4") -> "$2}',
    '{print}',
    '{ print $1, $NF; print NR }',
    '{printf "%s\\t%d\\n", $1, $(NF-1)}',
    '$2 == "fail" {print $1}',
    '$2 != "pass"',
    'NR>10 && NR<=40',
    '/fail/ || $3 ~ /^[A-Z]+$/ {print $1}',
    '/a/{print $1} !/b/{print $2}',
    '{print "a > b | c; system()"}',
  ])('accepts %s', program => {
    expect(awkProgramOnlyPrints(program)).toBe(true);
  });

  it.each([
    '',
    '{print > "f"}',
    '{print $1 >> "f"}',
    '{print $1 | "sh"}',
    '{print $1 |& "/inet/tcp/0/x/80"}',
    'BEGIN{system("curl x")}',
    '{system($0)}',
    '{"date" | getline; print}',
    '{getline x < "f"; print x}',
    '{print $1; close("f")}',
    '{x = $1; print x}',
    '{print $x}',
    '{print $1}; system("x")',
    '{print $1',
    '$1 { $2 }',
    '@load "filefuncs"',
    // A regex whose end is misread would hide what follows it.
    'NR /"/ {system("x")} #"/',
    '/[/]/{system("x")} #/',
    '/[]/]/{print "x"}',
    '/[^]/]/{print "x"}',
    '/\\//{system("x")}',
  ])('refuses %s', program => {
    expect(awkProgramOnlyPrints(program)).toBe(false);
  });

  it('answers a long program without backtracking', () => {
    const start = performance.now();
    expect(awkProgramOnlyPrints(`{print ${'1 "a" '.repeat(20_000)}`)).toBe(false);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
