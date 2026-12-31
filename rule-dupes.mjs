#!/usr/bin/env node
// Fails when one sentence of 8 or more words is in two or more rule files. A rule lives in one file.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RULE_FILES = ['global/CLAUDE.md', 'RULES.md', 'skills/cos/SKILL.md', 'skills/cos/reference.md', 'AGENTS.md'];
const MIN_WORDS = 8;

export function sentences(markdown) {
  return markdown
    .replace(/^\s*\|.*$/gm, (row) => `\n${row.split('|').join('\n\n')}\n`)
    .split(/\n\s*\n|\n(?=\s*(?:[-*+]|\d+\.|#+|\|)\s)/)
    .flatMap((block) =>
      block
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/^\s*(?:[-*+]|\d+\.|#+)\s+/gm, '')
        .replace(/__|[*`]/g, '')
        .replace(/[#>|]/g, ' ')
        .toLowerCase()
        .split(/(?<=[.!?])\s+/),
    )
    .map((s) => s.replace(/\s+/g, ' ').trim().replace(/[.!?:;,]+$/, ''))
    .filter((s) => s.split(' ').length >= MIN_WORDS);
}

export function findDupes(files) {
  const seen = new Map();
  for (const [name, text] of Object.entries(files)) {
    for (const s of new Set(sentences(text))) seen.set(s, [...(seen.get(s) ?? []), name]);
  }
  return [...seen].filter(([, names]) => names.length > 1).map(([sentence, names]) => ({ sentence, files: names }));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = dirname(fileURLToPath(import.meta.url));
  const has = (f) => existsSync(join(root, f));
  // A built starter ships neither AGENTS.md nor make-starter.mjs. Any other missing rule file is an error.
  const files = RULE_FILES.filter((f) => f !== 'AGENTS.md' || has(f) || has('make-starter.mjs'));
  const dupes = findDupes(Object.fromEntries(files.map((f) => [f, readFileSync(join(root, f), 'utf8')])));
  for (const d of dupes) console.log(`${d.files.join(', ')}: ${d.sentence}`);
  if (dupes.length) {
    console.log(`rule-dupes: ${dupes.length} sentence(s) in 2+ rule files. Keep each in one file; point to it from the others.`);
    process.exit(1);
  }
  console.log(`rule-dupes: pass (${files.length} files)`);
}
