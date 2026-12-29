import { describe, expect, it } from 'vitest';
import { extractSymbols, LANGUAGE_BY_EXT, LANGUAGES } from './repomaplanguages.js';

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

  it('ts/js: a default export wrapped in memo/forwardRef/observer/connect names the component', () => {
    const src = [
      "import { memo, forwardRef, observer, connect } from './wrappers';",
      'const App = () => 1;',
      'export default memo(App);',
      'export default React.memo(Panel);',
      'export default forwardRef(Input);',
      'export default observer(Counter);',
      'export default connect(mapState)(Screen);',
      'export default connect(mapState, mapDispatch)(List);',
      'export default memo(forwardRef(Nested));',
      'export default memo(function Named() { return null; });',
      'export default memo(() => null);',
      'export default memo(function () { return null; });',
      'export default defineConfig(options);',
      'export default createStore(reducer);',
      'export default memo(App2 as Component);',
    ].join('\n');
    expect(extractSymbols(src, '.ts')).toEqual([
      'Named',
      'App',
      'Panel',
      'Input',
      'Counter',
      'Screen',
      'List',
      'Nested',
    ]);
  });

  it.each([
    ['connect arguments', 'connect(mapState, {\n  fetchUser,\n})(App)', ['App']],
    ['type arguments', 'forwardRef<\n  HTMLDivElement,\n  Props\n>(App)', ['App']],
    ['a generic function', 'memo(function App<T>(props: T) {})', ['App']],
    ['null', 'memo(null)', []],
    ['a boolean', 'observer(true)', []],
  ])('ts/js: a wrapped default export with %s', (_label, wrapped, names) => {
    expect(extractSymbols(`export default ${wrapped};`, '.ts')).toEqual(names);
  });

  it('ts/js: a wrapped default export of an import is a re-export too', () => {
    const src = [
      'import { memo } from "react";',
      'import App from "./App";',
      'export default memo(App);',
    ].join('\n');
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

  it('vue: the file names the component, and the patterns see only the <script> block', () => {
    const src = [
      '<template>',
      '  <UserBadge :size="2" />',
      '  <button @click="onClick">{{ label }}</button>',
      '</template>',
      '<script setup lang="ts">',
      "import { helper } from './helper';",
      'export const props = defineProps<{ label: string }>();',
      'function hidden() {}',
      'const local = helper();',
      '</script>',
      '<style scoped>.button { color: red; }</style>',
    ].join('\n');
    expect(extractSymbols(src, '.vue', 'UserCard.vue')).toEqual(['UserCard', 'props']);
  });

  it('svelte: both script blocks, props included, and markup is not code', () => {
    const src = [
      '<script context="module" lang="ts">',
      'export const prerender = true;',
      '</script>',
      '',
      '<script lang="ts">',
      'export let count = 0;',
      'export function increment() { count += 1; }',
      'const local = 1;',
      '</script>',
      '',
      '<pre>export function quoted() {}</pre>',
      '<button on:click={increment}>{count}</button>',
    ].join('\n');
    expect(extractSymbols(src, '.svelte', 'Counter.svelte')).toEqual([
      'Counter',
      'increment',
      'prerender',
      'count',
    ]);
  });

  it('vue/svelte: an indented script body is read, and what is nested in it is not', () => {
    const src = [
      '<script lang="ts" context="module">',
      '\texport const prerender = true;',
      '</script>',
      '<script lang="ts">',
      '',
      "  import { helper } from './helper';",
      '  export let count = 0;',
      '  export function increment() {',
      '    export_const();',
      '  }',
      '  export { helper };',
      '  namespace Inner {',
      '    export const nested = 1;',
      '  }',
      '</script>',
    ].join('\n');
    const names = ['Counter', 'increment', 'prerender', 'count'];
    expect(extractSymbols(src, '.svelte', 'Counter.svelte')).toEqual(names);
    expect(extractSymbols(src.replaceAll('\n', '\r\n'), '.vue', 'Counter.vue')).toEqual(names);
  });

  it('vue/svelte: a file name that is not an identifier names nothing', () => {
    const route = ['<script lang="ts">', 'export let data;', '</script>', '<h1>{data}</h1>'];
    expect(extractSymbols(route.join('\n'), '.svelte', '+page.svelte')).toEqual(['data']);
    expect(extractSymbols('<script setup>const x = 1;</script>', '.vue', 'index.vue')).toEqual([
      'index',
    ]);
  });

  it('astro: the frontmatter and <script> blocks are code, and the file names the component', () => {
    const src = [
      '---',
      "import Layout from '../layouts/Layout.astro';",
      'export interface Props {',
      '  title: string;',
      '}',
      'export const prerender = true;',
      'const { title } = Astro.props;',
      '---',
      '',
      '<Layout title={title}>',
      '  <slot />',
      '</Layout>',
      '',
      '<script>',
      '  export function hydrate() {}',
      '</script>',
    ].join('\n');
    expect(extractSymbols(src, '.astro', 'BlogPost.astro')).toEqual([
      'BlogPost',
      'hydrate',
      'prerender',
      'Props',
    ]);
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

  it('dart: types, typedefs, top-level functions and declarations', () => {
    const src = [
      "import 'dart:async';",
      '',
      'const maxRetries = 3;',
      'final cache = <String, int>{};',
      'final List<String> items = [];',
      'late final String name = "";',
      '',
      'abstract class Store {',
      '  void save() {}',
      '  int _count() => 0;',
      '}',
      'enum Level { low, high }',
      'typedef IntList = List<int>;',
      '',
      'Future<void> loadConfig(String path) async {',
      '  final local = helper();',
      '  helper();',
      '  return local;',
      '}',
      'void helper() {}',
    ].join('\n');
    expect(extractSymbols(src, '.dart')).toEqual([
      'Store',
      'Level',
      'IntList',
      'loadConfig',
      'helper',
      'maxRetries',
      'cache',
      'items',
      'name',
    ]);
  });

  it('dart: generic functions, getters and typedefs; a keyword is never the name', () => {
    const src = [
      'T pick<T extends num>(List<T> items) => items.first;',
      'int get total => 1;',
      'ui.Image load(String path) {}',
      'typedef Decoder<T> = T Function(String);',
      'typedef void Callback(int code);',
      'extension on String {}',
      'extension Trim on String {}',
      'extension type const Id(int value) {}',
      'final void Function(int) onDone = handle;',
    ].join('\n');
    expect(extractSymbols(src, '.dart')).toEqual([
      'Trim',
      'Id',
      'Decoder',
      'Callback',
      'pick',
      'load',
      'total',
    ]);
  });

  it('scala: classes, traits, objects, defs and type aliases, private members dropped', () => {
    const src = [
      'package example',
      '',
      'case class Point(x: Int, y: Int)',
      'sealed trait Shape',
      'object Shape {',
      '  def fromJson(s: String): Shape = { parse(s) }',
      '  private def secret(): Unit = {}',
      '}',
      'class Circle(r: Double) extends Shape {',
      '  def this() = this(1.0)',
      '  override def area: Double = math.Pi * r * r',
      '  val local = r',
      '}',
      'protected class Box',
      'def helper(s: String) = {',
      '  val local = parse(s)',
      '  local',
      '}',
      'enum Color { case Red }',
      'type Alias = String',
      'private type Hidden = Int',
    ].join('\n');
    expect(extractSymbols(src, '.scala')).toEqual([
      'Point',
      'Shape',
      'Circle',
      'Box',
      'Color',
      'fromJson',
      'area',
      'helper',
      'Alias',
    ]);
  });

  it('elixir: modules, def and defmacro; defp and defstruct stay out', () => {
    const src = [
      'defmodule MyApp.User do',
      '  defstruct [:name, :email]',
      '',
      '  def new(name), do: %__MODULE__{name: name}',
      '',
      '  defp validate(x) do',
      '    check(x)',
      '    x',
      '  end',
      '',
      '  defmacro helper(x) do',
      '    quote do: unquote(x)',
      '  end',
      'end',
      'defprotocol MyApp.Priced do',
      'end',
      'defmodule MyApp.Billing.Invoice do',
      '  def unquote(name)(), do: 1',
      '  def total, do: 0',
      'end',
    ].join('\n');
    expect(extractSymbols(src, '.ex')).toEqual([
      'User',
      'Priced',
      'Invoice',
      'new',
      'helper',
      'total',
    ]);
  });

  it('zig: pub declarations, including a struct’s pub methods', () => {
    const src = [
      'const std = @import("std");',
      'const Local = struct {};',
      '',
      'pub fn init() void {}',
      'pub const Point = struct {',
      '    x: i32,',
      '    pub fn zero() Point { return .{ .x = 0 }; }',
      '};',
      'pub var count: usize = 0;',
      'pub extern "c" fn write(fd: c_int) isize;',
      '',
      'fn hidden() void {',
      '    const local = init();',
      '    _ = local;',
      '}',
      'test "init works" {}',
    ].join('\n');
    expect(extractSymbols(src, '.zig')).toEqual(['init', 'Point', 'zero', 'count', 'write']);
  });

  it('openscad: module and function, not a variable assignment or a call', () => {
    const src = [
      'module box(size = 10) {',
      '  cube(size);',
      '}',
      'function area(r) = 3.14 * r * r;',
      'size = 10;',
      'cube(size);',
      'module helper() {',
      '  box();',
      '}',
    ].join('\n');
    expect(extractSymbols(src, '.scad')).toEqual(['box', 'helper', 'area']);
  });

  it('sql: create table/view/function/type, not an index, trigger, sequence or column', () => {
    const src = [
      '-- 0001_init.sql',
      'CREATE TABLE IF NOT EXISTS user_accounts (',
      '  id bigint PRIMARY KEY,',
      '  email text NOT NULL',
      ');',
      'create or replace function public.touch_updated_at() returns trigger as $$',
      'begin',
      '  new.updated_at = now();',
      '  return new;',
      'end;',
      '$$ language plpgsql;',
      'CREATE MATERIALIZED VIEW active_users AS SELECT * FROM user_accounts;',
      "CREATE TYPE mood AS ENUM ('ok', 'sad');",
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_user_accounts_email ON user_accounts (email);',
      'create trigger set_updated_at before update on user_accounts for each row execute function touch_updated_at();',
      "INSERT INTO user_accounts (email) VALUES ('a@b.c');",
      "select count(*) from active_users where mood = 'ok';",
      'CREATE TEMP TABLE scratch (x int);',
      'CREATE SCHEMA billing;',
      'CREATE SEQUENCE billing.invoice_no;',
      'ALTER TABLE user_accounts ADD COLUMN created_at timestamptz;',
    ].join('\n');
    expect(extractSymbols(src, '.sql')).toEqual([
      'user_accounts',
      'touch_updated_at',
      'active_users',
      'mood',
      'scratch',
      'billing',
    ]);
  });

  it('sql: a quoted name in any dialect is read whole, and `IF` is never the name', () => {
    const src = [
      'CREATE TABLE `users` (id int);',
      'CREATE TABLE IF NOT EXISTS `shop`.`orders` (id int);',
      'CREATE TABLE [dbo].[Invoices] (id int);',
      'CREATE TABLE IF NOT EXISTS "public"."Post" (id int);',
      'CREATE TABLE "audit-log" (id int);',
      'CREATE TABLE warehouse.public.events (id int);',
      'CREATE OR ALTER PROCEDURE dbo.close_month AS SELECT 1;',
      'CREATE VIRTUAL TABLE search_index USING fts5(body);',
      'CREATE TABLE IF NOT EXISTS ${name} (id int);',
    ].join('\n');
    expect(extractSymbols(src, '.sql')).toEqual([
      'users',
      'orders',
      'Invoices',
      'Post',
      'audit-log',
      'events',
      'close_month',
      'search_index',
    ]);
  });

  it('terraform: resource/data labels, variables, outputs and modules', () => {
    const src = [
      'terraform {',
      '  required_version = ">= 1.0"',
      '}',
      '',
      'variable "region" {',
      '  type = string',
      '}',
      '',
      'resource "aws_s3_bucket" "logs" {',
      '  bucket = "app-${var.region}-logs"',
      '}',
      '',
      'data "aws_ami" "ubuntu" {',
      '  most_recent = true',
      '}',
      '',
      'module "vpc" {',
      '  source = "./modules/vpc"',
      '  region = var.region',
      '}',
      '',
      'output "bucket_arn" {',
      '  value = aws_s3_bucket.logs.arn',
      '}',
      '',
      'module "edge-cache" {',
      '}',
      '',
      'resource "aws_s3_bucket" "app-assets" {',
      '}',
      '',
      'locals {',
      '  tags = { Env = "prod" }',
      '}',
      '',
      'resource "aws_instance" "web" {',
      '  tags = local.tags',
      '}',
    ].join('\n');
    expect(extractSymbols(src, '.tf')).toEqual([
      'logs',
      'ubuntu',
      'app-assets',
      'web',
      'region',
      'vpc',
      'bucket_arn',
      'edge-cache',
    ]);
  });

  it('unknown extension yields nothing', () => {
    expect(extractSymbols('export function x() {}', '.md')).toEqual([]);
  });

  // A second row claiming an extension silently takes the first row's files: the lookup is a map
  // built row by row, so the last one wins. `.h` is C and Objective-C because one row holds both.
  it('every extension belongs to exactly one row, in lowercase, and is looked up', () => {
    const owners = new Map<string, number>();
    for (const lang of LANGUAGES) {
      for (const ext of lang.exts) {
        expect(ext).toBe(ext.toLowerCase());
        expect(ext.startsWith('.')).toBe(true);
        expect(LANGUAGE_BY_EXT.get(ext)).toBe(lang);
        owners.set(ext, (owners.get(ext) ?? 0) + 1);
      }
    }
    expect([...owners].filter(([, count]) => count > 1)).toEqual([]);
    expect(LANGUAGE_BY_EXT.size).toBe(owners.size);
  });
});
