import { describe, expect, it } from 'vitest';
import { resolveLanguage } from '../ui/highlight.js';
import { detectLanguage } from './intraline.js';

describe('detectLanguage', () => {
  it.each([
    ['src/a.TS', 'typescript'],
    ['include/a.h', 'cpp'],
    ['a.c', 'c'],
    ['A.cs', 'csharp'],
    ['A.java', 'java'],
    ['build.gradle.kts', 'kotlin'],
    ['A.swift', 'swift'],
    ['a.php', 'php'],
    ['a.lua', 'lua'],
    ['a.sql', 'sql'],
    ['a.R', 'r'],
    ['a.pl', 'perl'],
    ['a.gql', 'graphql'],
    ['icon.svg', 'xml'],
    ['a.less', 'less'],
    ['a.ini', 'ini'],
    ['a.zsh', 'bash'],
    ['a.ps1', 'powershell'],
    ['rules.mk', 'makefile'],
    ['api.dockerfile', 'dockerfile'],
    ['Dockerfile', 'dockerfile'],
    ['my.app/Dockerfile.dev', 'dockerfile'],
    ['Containerfile', 'dockerfile'],
    ['my.app/Makefile', 'makefile'],
  ])('reads %s as %s, a registered grammar', (path, language) => {
    expect(detectLanguage(path)).toBe(language);
    expect(resolveLanguage(language)).toBe(language);
  });

  it.each(['notes.txt', 'LICENSE', 'Makefile/notes', 'dockerfile-notes', '.dockerignore'])(
    'leaves %s plain',
    path => {
      expect(detectLanguage(path)).toBe('plaintext');
    },
  );
});
