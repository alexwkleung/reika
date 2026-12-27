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
