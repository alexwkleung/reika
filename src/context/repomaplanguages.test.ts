import { describe, expect, it } from 'vitest';
import { extractSymbols } from './repomaplanguages.js';

describe('extractSymbols', () => {
  it('ts/js: exported declarations only, plus CommonJS exports', () => {
    const src = [
      'export function alpha() {}',
      'export default async function beta() {}',
      'export const gamma = 1;',
      'export abstract class Delta {}',
      'export type Eps = string;',
      'export interface Zeta {}',
      'export const enum Eta { A }',
      'function hidden() {}',
      'const alsoHidden = 2;',
      'exports.theta = () => {};',
    ].join('\n');
    expect(extractSymbols(src, '.ts')).toEqual([
      'beta',
      'alpha',
      'gamma',
      'Delta',
      'Eps',
      'Zeta',
      'Eta',
      'theta',
    ]);
  });

  it('ts/js: an export list names what it exports, not the local binding', () => {
    const src = [
      'const a = 1;',
      'const b = 2;',
      'export { a, b as c, d as default };',
      'export {',
      '  multi,',
      '  other as renamed,',
      '};',
      'export { away } from "./away";',
      'export * from "./star";',
      'notExported();',
    ].join('\n');
    expect(extractSymbols(src, '.ts')).toEqual(['a', 'c', 'd', 'multi', 'renamed']);
  });

  it('ts: a name imported and exported again is a re-export, not a definition', () => {
    const src = [
      "import { type CiteSource, helper as localHelper } from './sources';",
      'import defaultThing from "./thing";',
      'export type { CiteSource };',
      'export { localHelper as helper };',
      'export { defaultThing };',
      'export const own = 1;',
    ].join('\n');
    expect(extractSymbols(src, '.ts')).toEqual(['own']);
  });

  it('ts/js: `export default App` names the binding', () => {
    const src = [
      'const App = () => 1;',
      'export default App;',
      'const localOnly = () => 2;',
      'export default useSomething();',
      'export default () => 3;',
      'export default { anonymous: 1 };',
    ].join('\n');
    expect(extractSymbols(src, '.ts')).toEqual(['App']);
  });

  it('ts/js: a default-exported import is a re-export, not a definition', () => {
    const src = ['import App from "./App";', 'export default App;'].join('\n');
    expect(extractSymbols(src, '.ts')).toEqual([]);
  });

  it('js: a file with no semicolons keeps its own names after an import', () => {
    const src = [
      "import './app.css'",
      "import thing from './thing'",
      "import * as ns from './ns'",
      "import other, { helper } from './other'",
      'const own = 1',
      'const App = () => own',
      'export { own, thing, ns, helper }',
      'export default App',
    ].join('\n');
    expect(extractSymbols(src, '.js')).toEqual(['App', 'own']);
  });

  it('ts/js: comments inside an export list name nothing and hide nothing', () => {
    const src = ['export {', '  // public, stable', '  a,', '  b, // the b', '  /* c */ c,', '};'];
    expect(extractSymbols(src.join('\n'), '.ts')).toEqual(['a', 'b', 'c']);
  });

  it('ts/js: a literal or part of a longer word is not an export name', () => {
    expect(extractSymbols('export default null;', '.ts')).toEqual([]);
    expect(extractSymbols('module.exports = true;', '.js')).toEqual([]);
    expect(extractSymbols('export default functionRegistry;', '.ts')).toEqual(['functionRegistry']);
  });

  it('ts/js: generator declarations keep their name', () => {
    const src = [
      'export function* gen() {}',
      'export async function* stream() {}',
      'export default function* main() {}',
      'function* hidden() {}',
      'const g = gen();',
    ].join('\n');
    expect(extractSymbols(src, '.ts')).toEqual(['main', 'gen', 'stream']);
  });

  it('js: module.exports forms, spreads and calls ignored', () => {
    const src = [
      'module.exports = { a, b: inner, ...spread };',
      'module.exports = Foo;',
      'module.exports.foo = 1;',
      'module.exports = require("./dep");',
      'module.exports = makeThing();',
      'const local = 1;',
    ].join('\n');
    expect(extractSymbols(src, '.js')).toEqual(['a', 'b', 'Foo', 'foo']);
  });

  it('js: a module.exports object gives its own keys, not parameters or nested values', () => {
    const src = [
      'module.exports = {',
      '  // main, entry',
      '  run,',
      '  add(x, y) { return { x, y }; },',
      '  async load(p, q) {},',
      '  get size() { return 1; },',
      '  made: make(r, s),',
      '  list: [t, 2],',
      '  rules: { semi: 2, quotes: 1 },',
      "  text: 'a, b }',",
      '  pattern: /[{,"]/,',
      '  arrow: (u, v) => u,',
      '  last,',
      '};',
      'const after = { no: 1, nope: 2 };',
    ].join('\n');
    expect(extractSymbols(src, '.js')).toEqual([
      'run',
      'add',
      'load',
      'size',
      'made',
      'list',
      'rules',
      'text',
      'pattern',
      'arrow',
      'last',
    ]);
  });

  it('js: module.exports assigned together with exports', () => {
    expect(extractSymbols('exports = module.exports = debug;', '.js')).toEqual(['debug']);
    expect(extractSymbols('module.exports = exports = { a, b };', '.js')).toEqual(['a', 'b']);
  });

  it('ts: an import shown in a doc comment does not hide the export', () => {
    const src = ['/**', "import isCi from 'is-ci';", '*/', 'export default isCi;'].join('\n');
    expect(extractSymbols(src, '.ts')).toEqual(['isCi']);
  });

  it('js: a required module exported again is a re-export', () => {
    const src = [
      "const a = require('./a');",
      "const { b, c: d } = require('./b');",
      'module.exports = { a, b, renamed: d, e: require("./e"), own, wrapped: a.make() };',
      'module.exports.f = require("./f");',
      'exports.g = require("./g");',
      'module.exports = a;',
    ].join('\n');
    expect(extractSymbols(src, '.js')).toEqual(['own', 'wrapped']);
  });

  it('ts: declared declarations and namespaces', () => {
    const src = [
      'export declare function a(): void;',
      'export declare const z: number;',
      'export declare abstract class Base {}',
      'export namespace NS {',
      '  const local = 2;',
      '}',
      'declare function ambient(): void;',
      'const other = 2;',
    ].join('\n');
    expect(extractSymbols(src, '.ts')).toEqual(['a', 'z', 'Base', 'NS']);
  });

  it('python: top-level def/class, underscore-private dropped, methods not captured', () => {
    const src = [
      'import os',
      'def public_fn():',
      '    pass',
      'async def fetch():',
      '    pass',
      'def _private():',
      '    pass',
      'class Widget:',
      '    def method(self):',
      '        pass',
    ].join('\n');
    expect(extractSymbols(src, '.py')).toEqual(['public_fn', 'fetch', 'Widget']);
  });

  it('go: exported names only, receivers and grouped type blocks handled', () => {
    const src = [
      'package store',
      'func New() *Store { return nil }',
      'func (s *Store) Get(k string) string { return "" }',
      'func helper() {}',
      'type Store struct{}',
      'type (',
      '\tOption struct{}',
      '\tsecret struct{}',
      ')',
      'const MaxSize = 10',
      'var debug = false',
    ].join('\n');
    expect(extractSymbols(src, '.go')).toEqual(['New', 'Get', 'Store', 'Option', 'MaxSize']);
  });

  it('go: names in a grouped const/var block; lowercase and inside-func locals dropped', () => {
    const src = [
      'package p',
      'const (',
      '\tMaxSize = 10',
      '\tsecret = 2',
      ')',
      'var (',
      '\tDefaultName string = "x"',
      '\tWidth, Height int',
      ')',
      'func f() {',
      '\tx := 1',
      '\tx = 2',
      '}',
    ].join('\n');
    expect(extractSymbols(src, '.go')).toEqual(['MaxSize', 'DefaultName', 'Width', 'Height']);
  });

  it('go: iota members keep their whole name; fields and arguments of a value stay out', () => {
    const src = [
      'const ( // colors',
      '\tRed Color = iota',
      '\tGreen',
      '\tBlue // last',
      ')',
      'var (',
      ')',
      'var (',
      '\tDefaults = Config{',
      '\t\tName: "x",',
      '\t}',
      '\tMade = build(',
      '\t\tArg,',
      '\t)',
      '\tAfter = 1',
      ')',
    ];
    const names = ['Red', 'Green', 'Blue', 'Defaults', 'Made', 'After'];
    expect(extractSymbols(src.join('\n'), '.go')).toEqual(names);
    expect(extractSymbols(src.join('\r\n'), '.go')).toEqual(names);
  });

  it('rust: top-level items and pub methods; mod and private methods stay out', () => {
    const src = [
      'use std::fmt;',
      'pub struct Hasher;',
      'pub(crate) enum Mode { A }',
      'fn private_top() {}',
      'pub const fn fast() {}',
      'const LIMIT: u32 = 1;',
      'impl Hasher {',
      '    pub fn new() -> Self { Hasher }',
      '    fn internal(&self) {}',
      '}',
      'macro_rules! make { () => {} }',
      '#[cfg(test)]',
      'mod tests {}',
    ].join('\n');
    expect(extractSymbols(src, '.rs')).toEqual([
      'Hasher',
      'Mode',
      'private_top',
      'fast',
      'LIMIT',
      'new',
      'make',
    ]);
  });

  it('rust: static mut names the static, not `mut`', () => {
    const src = [
      'pub static mut G: i32 = 0;',
      'static mut hidden: u8 = 1;',
      'pub static MAX: usize = 2;',
      'let mut local = 3;',
    ].join('\n');
    expect(extractSymbols(src, '.rs')).toEqual(['G', 'hidden', 'MAX']);
  });

  it('java/c#: types plus public/protected members, calls and locals ignored', () => {
    const src = [
      'package app;',
      'public final class Service implements Runnable {',
      '  private final Map<String, List<Integer>> cache = new HashMap<>();',
      '  public Service(Config c) {}',
      '  public static void main(String[] args) {',
      '    Service s = create(args);',
      '    if (s == null) return;',
      '  }',
      '  protected Map<String, Integer> lookup(String k) { return null; }',
      '  private void internal() {}',
      '  public override string ToString() { return ""; }',
      '  interface Callback {}',
      '  public record Point(int x, int y) {}',
      '}',
    ].join('\n');
    expect(extractSymbols(src, '.java')).toEqual([
      'Service',
      'Callback',
      'Point',
      'main',
      'lookup',
      'ToString',
    ]);
  });

  it('c#: record struct names the record, not `struct`', () => {
    const src = [
      'public record struct P(int X);',
      'public record class Sub(int X) : Base;',
      'public record Point(int x, int y);',
      'class Plain {',
      '  void local() {}',
      '}',
    ].join('\n');
    expect(extractSymbols(src, '.cs')).toEqual(['P', 'Sub', 'Point', 'Plain']);
  });

  it('kotlin: classes, objects, fun with generics and receivers', () => {
    const src = [
      'data class User(val id: Int)',
      'object Registry {',
      '  fun <T> register(item: T) {}',
      '  private fun String.shout(): String = this',
      '}',
      'suspend fun load(): User = User(1)',
      'typealias Handler = (User) -> Unit',
    ].join('\n');
    expect(extractSymbols(src, '.kt')).toEqual([
      'User',
      'Registry',
      'register',
      'shout',
      'load',
      'Handler',
    ]);
  });

  it('swift: func/struct/protocol/extension with modifiers and attributes', () => {
    const src = [
      'import Foundation',
      'public struct Point { var x: Int }',
      'protocol Drawable {}',
      'extension Point: Drawable {',
      '  @discardableResult public func draw() -> Bool { true }',
      '  class func make() -> Point { Point(x: 0) }',
      '}',
      'final class Canvas {}',
    ].join('\n');
    expect(extractSymbols(src, '.swift')).toEqual(['Point', 'Drawable', 'draw', 'make', 'Canvas']);
  });

  it('swift: indirect, nonisolated and attributed declarations', () => {
    const src = [
      'indirect enum E { case a }',
      'public nonisolated func n() {}',
      '@available(iOS 13, *) func av() {}',
      'let localOnly = 1',
      'compute(n)',
    ].join('\n');
    expect(extractSymbols(src, '.swift')).toEqual(['E', 'n', 'av']);
  });

  it('c/c++: column-0 definitions and prototypes; pointers, methods, structs, typedefs', () => {
    const src = [
      '#include <stdio.h>',
      '#define ARRAY_LEN(a) (sizeof(a) / sizeof((a)[0]))',
      'static void *alloc_buf(size_t n);',
      'int main(int argc, char **argv) {',
      '  if (argc > 1) return run(argv[1]);',
      '  return 0;',
      '}',
      'std::string Parser::next_token() {',
      '  return "";',
      '}',
      'typedef struct node {',
      '  int v;',
      '} node_t;',
      'typedef void (*callback_t)(int);',
      'enum class Color : int { Red };',
      'MODULE_INIT(setup);',
      'else if (x) {}',
      'void __attribute__((noinline)) hot_path(void);',
    ].join('\n');
    expect(extractSymbols(src, '.c')).toEqual([
      'alloc_buf',
      'main',
      'next_token',
      'node',
      'Color',
      'node_t',
    ]);
  });

  it('c++: a class indented inside a namespace; forward declarations and methods stay out', () => {
    const src = [
      'namespace n {',
      '  class Thing {',
      '  public:',
      '    void method();',
      '  };',
      '  struct Forward;',
      '}',
      'void top_level() {}',
    ].join('\n');
    expect(extractSymbols(src, '.cpp')).toEqual(['top_level', 'Thing']);
  });

  it('c/c++: template parameters, qualified uses and carried-over casts are not definitions', () => {
    const src = [
      'template <',
      '  typename A,',
      '  class T',
      '>',
      'class Box',
      '{',
      '};',
      'struct Outer {',
      '  struct ns::Used field;',
      '};',
      'int sum(int a) {',
      '  return a',
      '      + (int) offset',
      '      - (long)width;',
      '}',
    ].join('\n');
    expect(extractSymbols(src, '.cpp')).toEqual(['sum', 'Box', 'Outer']);
  });

  it('objective-c: interfaces, protocols and methods', () => {
    const src = [
      '@interface Foo : NSObject',
      '- (void)doThing:(int)x;',
      '+ (instancetype)shared;',
      '@end',
      '@protocol P',
      '- (void)required;',
      '@end',
      '@implementation Foo',
      'static void helper(void) {}',
      '  [Foo new];',
    ].join('\n');
    expect(extractSymbols(src, '.m')).toEqual([
      'helper',
      'Foo',
      'P',
      'doThing',
      'shared',
      'required',
    ]);
  });

  it('objective-c: a forward-declared protocol is not a definition', () => {
    const src = ['@protocol Later;', '@protocol One, Two;', '@protocol Real <NSObject>'].join('\n');
    expect(extractSymbols(src, '.h')).toEqual(['Real']);
  });

  it('ruby: def with self. and punctuation, class/module', () => {
    const src = [
      'module Billing',
      '  class Invoice',
      '    def self.build(x) end',
      '    def paid?; end',
      '    def total=(v) end',
      '  end',
      'end',
    ].join('\n');
    expect(extractSymbols(src, '.rb')).toEqual(['build', 'paid?', 'total=', 'Billing', 'Invoice']);
  });

  it('php: functions with modifiers/reference return, classes/traits/enums', () => {
    const src = [
      '<?php',
      'function helper(): void {}',
      'final class Cart {',
      '  public static function &create(): self {}',
      '}',
      'trait Loggable {}',
      'enum Suit: string {}',
    ].join('\n');
    expect(extractSymbols(src, '.php')).toEqual(['helper', 'create', 'Cart', 'Loggable', 'Suit']);
  });

  it('lua: function forms, dotted and method names reduced to the last segment', () => {
    const src = [
      'local M = {}',
      'function M.setup(opts) end',
      'function M:run() end',
      'local function helper() end',
      'M.teardown = function() end',
      'local cb = function() end',
    ].join('\n');
    expect(extractSymbols(src, '.lua')).toEqual(['setup', 'run', 'helper', 'teardown', 'cb']);
  });

  it('shell: both function syntaxes', () => {
    const src = [
      '#!/bin/sh',
      'log() {',
      '  echo "$@"',
      '}',
      'function check-deps {',
      '  :',
      '}',
    ].join('\n');
    expect(extractSymbols(src, '.sh')).toEqual(['log', 'check-deps']);
  });

  it('unknown extension yields nothing', () => {
    expect(extractSymbols('export function x() {}', '.md')).toEqual([]);
  });
});
