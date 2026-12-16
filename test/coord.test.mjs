import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { harnessWorktrees, openLoops, recentClaims, renderCoord } from '../coord.mjs';

test('recentClaims keeps claude and agy claims from the last 3 days only', () => {
  const text = ['- 2026-12-16 09:00 claude | shop | login bug', '- 2026-12-15 agy | harness | review', '- 2026-12-01 10:00 claude | old', '- 2026-12-16 | no harness name', '| 12-16 | table row'].join('\n');
  assert.deepEqual(recentClaims(text, new Date('2026-12-16T12:00:00Z')), ['- 2026-12-16 09:00 claude | shop | login bug', '- 2026-12-15 agy | harness | review']);
});

test('openLoops lists recent unfinished loops and skips done, old, gone, pstack and broken files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'coord-'));
  const loop = join(dir, '.claude', 'loop');
  mkdirSync(loop, { recursive: true });
  writeFileSync(join(loop, 'a.json'), JSON.stringify({ goal: 'fix login bug', dir: dir, started: '2026-12-15T10:00:00Z', done: false }));
  writeFileSync(join(loop, 'b.json'), JSON.stringify({ goal: 'finished', started: '2026-12-15T10:00:00Z', done: true }));
  writeFileSync(join(loop, 'd.json'), JSON.stringify({ goal: 'old', started: '2026-11-01T10:00:00Z', done: false }));
  writeFileSync(join(loop, 'e.json'), JSON.stringify({ goal: 'folder gone', dir: join(dir, 'gone'), started: '2026-12-15T10:00:00Z', done: false }));
  writeFileSync(join(loop, 'a.pstack.json'), '{}');
  writeFileSync(join(loop, 'c.json'), '{not json');
  assert.deepEqual(openLoops(dir, new Date('2026-12-16T12:00:00Z')).map((l) => l.goal), ['fix login bug']);
  assert.deepEqual(openLoops(join(dir, 'missing')), []);
});

test('harnessWorktrees keeps claude/, agy/ and task/ branches only', () => {
  const porcelain = 'worktree /a\nbranch refs/heads/main\n\nworktree /b\nbranch refs/heads/claude/coord-check\n\nworktree /c\nbranch refs/heads/agy/review\n\nworktree /d\nbranch refs/heads/task/x\n\nworktree /e\nbranch refs/heads/feature/y\n';
  assert.deepEqual(harnessWorktrees(porcelain).map((w) => w.branch), ['claude/coord-check', 'agy/review', 'task/x']);
  assert.equal(harnessWorktrees(porcelain)[0].path, '/b');
});

test('renderCoord says when open PRs could not be checked', () => {
  const out = renderCoord({ claims: [], perProject: [{ id: 'shop', loops: [{ goal: 'g', dir: '/w' }], branches: ['agy/x'] }], prs: null });
  assert.match(out, /shop: loop "g" in \/w/);
  assert.match(out, /shop: agy\/x/);
  assert.match(out, /Open PRs: not checked/);
});
