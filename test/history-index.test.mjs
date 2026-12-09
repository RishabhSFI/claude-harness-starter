import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = realpathSync(join(fileURLToPath(import.meta.url), '..', '..'));
let tmp, env;
const hindex = (...a) => spawnSync('node', [join(ROOT, 'cos.mjs'), 'hindex', ...a], { encoding: 'utf8', env }).stdout;

const chat = (dir, id, prompt, reply, extra = []) => {
  mkdirSync(join(tmp, 'projects', dir), { recursive: true });
  writeFileSync(join(tmp, 'projects', dir, `${id}.jsonl`), [
    JSON.stringify({ type: 'user', message: { content: prompt }, cwd: '/w', gitBranch: 'feat-x', timestamp: '2026-11-01T10:00:00Z' }),
    JSON.stringify({ type: 'assistant', timestamp: '2026-11-01T11:00:00Z', message: { content: [{ type: 'text', text: reply }, { type: 'tool_use', name: 'Edit', input: { file_path: '/w/f.ts' } }] } }),
    ...extra,
  ].join('\n') + '\n');
};

before(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'hidx-')));
  env = { ...process.env, COS_PROJECTS_DIR: join(tmp, 'projects'), COS_INDEX_DIR: join(tmp, 'index'), COS_NOTES_DIR: join(tmp, 'notes') };
  chat('-p-one', 'aaa111', 'Fix the carrier invoice export', 'Opened https://github.com/me/repo/pull/42 for it.');
  chat('-p-two', 'bbb222', 'Redesign the pricing page', 'Done with the hero.');
  mkdirSync(join(tmp, 'notes'), { recursive: true });
  writeFileSync(join(tmp, 'notes', 'ccc333.md'), '# Chat state\n\n## Goal (first prompt)\nMigrate the zebra database\n\n## Next\nrun migration\n');
});
after(() => rmSync(tmp, { recursive: true, force: true }));

describe('history index', () => {
  test('build indexes chats and notes, then only rescans changes', () => {
    assert.match(hindex('build'), /Indexed 3 chats \(3 new or changed\)/);
    assert.match(hindex('build'), /Indexed 3 chats \(0 new or changed\)/);
    chat('-p-two', 'bbb222', 'Redesign the pricing page', 'Done with the hero and footer.');
    assert.match(hindex('build'), /\(1 new or changed\)/);
  });

  test('find ranks by keyword and prints id, title, PR and path', () => {
    const out = hindex('find', 'invoice', 'export');
    const lines = out.trim().split('\n');
    assert.match(lines[0], /^aaa111 2026-11-01 Fix the carrier invoice export \[me\/repo\/pull\/42\] .*aaa111\.jsonl$/);
    assert.match(hindex('find', 'zebra'), /^ccc333 /);
    assert.match(hindex('find', 'nonexistentword'), /No matches/);
  });

  test('show prints the stored record', () => {
    const r = JSON.parse(hindex('show', 'aaa'));
    assert.equal(r.id, 'aaa111');
    assert.deepEqual(r.branches, ['feat-x']);
    assert.equal(r.files, 1);
    assert.deepEqual(r.prs, ['github.com/me/repo/pull/42']);
  });

  test('a huge transcript is read within bounds', () => {
    chat('-p-big', 'ddd444', 'Huge session about quasar', 'ok', [JSON.stringify({ type: 'user', message: { content: 'x'.repeat(3_000_000) } })]);
    const t = Date.now();
    hindex('build');
    assert.match(hindex('find', 'quasar'), /^ddd444 /);
    assert.ok(Date.now() - t < 5000);
  });
});
