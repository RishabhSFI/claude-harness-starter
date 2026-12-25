import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reservations, sharedQueue, liveClaims, legacyConflict, harnessWorktrees, openLoops, owedReviews, recentClaims, renderCoord } from '../coord.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';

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

test('a review owed after an owner override stays in the shared-work check until it is marked reviewed, whatever its age', () => {
  const text = ['- 2026-10-02 14:05 owed | Gemini review of acme/shop#12 at abc1234 | owner: "ship now" | got a fresh Opus review', '- 2026-12-16 reviewed | Gemini review of acme/shop#9 | reports/x.md', '- 2026-12-16 09:00 claude | shop | owed money page', '| owed | table row |'].join('\n');
  assert.deepEqual(owedReviews(text), [text.split('\n')[0]]);
  const out = renderCoord({ claims: [], owed: owedReviews(text), perProject: [], prs: [] });
  assert.match(out, /Reviews owed after an owner override \(1\)\. Each stays here until the other family has reviewed the merged commit:\n {2}- 2026-10-02 14:05 owed \| Gemini review of acme\/shop#12/);
  assert.doesNotMatch(renderCoord({ claims: [], perProject: [], prs: [] }), /Reviews owed/);
  const many = Array.from({ length: 20 }, (_, i) => `- 2026-12-${String(i + 1).padStart(2, '0')} owed | Gemini review of acme/shop#${i + 1}`);
  const all = renderCoord({ claims: [], owed: owedReviews(many.join('\n')), perProject: [], prs: [] });
  for (const l of many.slice(0, 12)) assert.ok(all.includes(l), `the oldest 12 owed lines are listed: ${l}`);
  assert.ok(!all.includes(many[12]), 'the list is capped at 12 like claims');
  assert.match(all, /\(20\)\./, 'the header still counts every owed line');
  assert.match(all, /8 more/);
});

test('shared queue rejects item and branch collisions until release', () => {
  const dir = mkdtempSync(join(tmpdir(), 'claims-'));
  for (const name of ['claim.mjs', 'coord.mjs']) copyFileSync(new URL('../' + name, import.meta.url), join(dir, name));
  mkdirSync(join(dir, 'wiki/topics'), { recursive: true });
  const queue = join(dir, 'wiki/topics/owner-requests.md');
  writeFileSync(queue, 'old notes');
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
  const linked = join(dir, 'linked');
  git('worktree', 'add', '--detach', linked);
  const run = (...args) => spawnSync(process.execPath, ['claim.mjs', ...args], { cwd: linked }).status;
  for (const branch of ['codex/a', 'main', '-claude/a']) assert.equal(run('cos', 'x:1', branch), 1);
  assert.equal(run('agy', 'x:1', 'claude/a'), 1);
  mkdirSync(queue + '.lock');
  assert.equal(run('agy', 'x:1', 'task/a'), 1);
  utimesSync(queue + '.lock', 1, 1);
  const holder = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync('.git/claims.sqlite');
    db.exec('BEGIN EXCLUSIVE');
    process.kill(process.pid, 'SIGKILL');
  `], { cwd: dir });
  assert.equal(holder.signal, 'SIGKILL');
  assert.equal(run('codex', 'x:1', 'task/a'), 1);
  assert.equal(run('agy', 'x:1', 'task/a'), 0);
  assert.equal(run('codex', 'x:1', 'codex/a'), 1);
  assert.equal(run('agy', 'x:2', 'task/a'), 1);
  assert.equal(run('cos', 'x:1', 'claude/a', 'released'), 1);
  assert.equal(run('codex', 'X:PR-1', 'codex/b'), 1);
  assert.equal(run('agy', 'y:1', 'task/a'), 0);
  assert.equal(run('agy', 'y:1', 'task/a', 'released'), 0);
  assert.equal(readFileSync(join(linked, 'wiki/topics/owner-requests.md'), 'utf8'), 'old notes');
  assert.equal(run('agy', 'x:1', 'task/a', 'released'), 0);
  assert.equal(run('codex', 'x:1', 'codex/a'), 0);
  const live = liveClaims(readFileSync(queue, 'utf8'));
  assert.match(renderCoord({ live, claims: [], perProject: [], prs: [] }), /owner: codex \| x:pr-1 \| codex\/a/);
  assert.equal(harnessWorktrees('worktree /a\nbranch refs/heads/codex/a')[0].branch, 'codex/a');
});

test('renewal resets the 12 hour deadline', () => {
  const row = hour => `- 2026-12-20T${hour}:00:00Z cos | x:1 | claude/a | working`;
  const now = new Date('2026-12-20T13:00:00Z');
  assert.equal(liveClaims(row('01'), now).length, 0);
  assert.equal(liveClaims(row('01') + '\n' + row('02'), now).length, 1);
});

test('legacy owners block matching items and branches and future entries are ignored', () => {
  const now = new Date('2026-12-21T12:00:00-05:00');
  const hit = line => legacyConflict(line, 'shop:pr-9', 'codex/fix', now);
  assert.ok(hit('- 2026-12-21 11:00 claude | shop | PR #9'));
  assert.ok(hit('- 2026-12-21 agy | shop | codex/fix'));
  assert.ok(!hit('- 2026-12-21 agy | other | PR #9'));
  assert.ok(!hit('- 2026-12-21 13:00 claude | shop | PR #9'));
  assert.ok(!hit('- 2026-12-21 00:00 claude | shop | PR #9'));
  assert.equal(recentClaims('- 2026-12-21 codex | summary', now).length, 1);
  assert.deepEqual(liveClaims('- 2026-12-22T00:00:00Z cos | x:1 | claude/a | working', now), []);
});

function claimFixture(notes = '') {
  const dir = mkdtempSync(join(tmpdir(), 'lane-'));
  execFileSync('git', ['init', '-q', dir]);
  for (const script of ['claim.mjs', 'coord.mjs']) copyFileSync(new URL('../' + script, import.meta.url), join(dir, script));
  mkdirSync(join(dir, 'wiki/topics'), { recursive: true });
  const file = join(dir, 'wiki/topics/owner-requests.md');
  writeFileSync(file, notes);
  writeFileSync(join(dir, 'projects.json'), JSON.stringify({ projects: [{ id: 'shop', repos: ['example/store'] }] }));
  const run = (args, extra = {}) => spawnSync(process.execPath, ['claim.mjs', ...args], {
    cwd: dir, encoding: 'utf8', timeout: 6000, env: { ...process.env, ...extra },
  });
  return { dir, file, run };
}

const take = ['codex', 'shop:pr-9', 'codex/fix'];
const clock = new Date('2026-12-21T10:00:00Z');
const agyNote = '- 2026-12-21T06:58Z agy | shop | fix PR #9 | task/fix | working';
const matches = text => legacyConflict(text, take[1], take[2], clock);

test('ISO Antigravity notes are visible and reserve both PR and branch for twelve hours', () => {
  assert.deepEqual(recentClaims(agyNote, clock), [agyNote]);
  assert.ok(matches(agyNote));
  assert.ok(legacyConflict(agyNote, 'shop:other', 'task/fix', clock));
  assert.ok(!legacyConflict(agyNote, take[1], take[2], new Date('2026-12-21T18:58Z')));
  assert.ok(matches(agyNote.replace('06:58Z', '06:58:01.321Z')));
});

test('legacy check rejects an actual CLI claim without writing', () => {
  const note = '- ' + new Date().toISOString() + ' agy | shop | PR #9';
  const { run, file } = claimFixture(note);
  const result = run(take);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /legacy/i);
  assert.equal(readFileSync(file, 'utf8'), note);
});

test('exclusive writer lock blocks an actual competing CLI claim', () => {
  const { dir, file, run } = claimFixture();
  const db = new DatabaseSync(join(dir, '.git/claims.sqlite'));
  try {
    db.exec('BEGIN EXCLUSIVE');
    const result = run(take);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Queue busy/);
    assert.equal(readFileSync(file, 'utf8'), '');
  } finally {
    db.close();
  }
  assert.equal(run(take).status, 0);
});

test('progress cannot block renewal and release lets the next owner take over', () => {
  const { run, file } = claimFixture();
  assert.equal(run(take).status, 0);
  writeFileSync(file, '- ' + new Date().toISOString() + ' codex | shop | PR #9 progress\n', { flag: 'a' });
  assert.equal(run(take).status, 0);
  assert.equal(run([...take, 'released']).status, 0);
  assert.equal(run(['cos', 'shop:9', 'claude/fix']).status, 0);
});

test('release clears only earlier matching owner and item notes', () => {
  const note = '- 2026-12-21 agy | shop | PR #9 | PR #8';
  const release = '- 2026-12-21T09:25:00Z agy | shop:pr-9 | task/fix | released';
  const text = [note, release].join('\n');
  assert.ok(!matches(text));
  assert.ok(matches([release, note].join('\n')));
  assert.ok(matches(text.replace('agy | shop |', 'claude | shop |')));
  assert.ok(legacyConflict(text, 'shop:8', take[2], clock));
  assert.ok(!matches(text.replaceAll('agy', 'claude').replace('Z claude', 'Z cos')));
});

test('CRLF and malformed queue notes do not prevent parsing later lines', () => {
  const text = '- 2026-12-21 agy | shop | not this one\r\n- 2026-12-21 claude\r\n- 2026-12-21 codex | shop | PR #9\r\n';
  assert.equal(recentClaims(text, clock).length, 3);
  assert.ok(matches(text));
  assert.ok(!matches(text.replace('#9', '#90')));
});

test('impossible calendar dates never reserve work', () => {
  const now = new Date('2026-03-01T08:00:00Z');
  for (const date of ['2026-02-29', '2026-02-29T06:00Z', '2026-03-01T25:10Z']) {
    const note = '- ' + date + ' agy | shop | PR #9';
    assert.deepEqual(recentClaims(note, now), []);
    assert.ok(!legacyConflict(note, take[1], take[2], now));
  }
  assert.equal(liveClaims('- 2026-02-29T03:00Z agy | shop:9 | task/fix | working', now).length, 0);
});

test('inherited Git directory variables cannot redirect the queue', () => {
  const real = claimFixture();
  const other = claimFixture('unrelated');
  const result = real.run(take, { GIT_DIR: join(other.dir, '.git'), GIT_WORK_TREE: other.dir, GIT_COMMON_DIR: join(other.dir, '.git') });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(other.file, 'utf8'), 'unrelated');
  assert.match(readFileSync(real.file, 'utf8'), /shop:pr-9/);
});

test('claim values reject non-ASCII and controls', () => {
  for (const args of [['codex', 'shop:répair', 'codex/fix'], ['codex', 'shop:1', 'codex/répair'], ['codex', 'shop:1', 'codex/a\u200bb']]) {
    assert.equal(claimFixture().run(args).status, 1);
  }
});

for (const [name, item, branch] of [
  ['PR slash', 'shop:pr/9', 'codex/b'],
  ['PR dash and hash', 'shop:pr-#9', 'codex/b'],
  ['pull shorthand', 'shop:pull-9', 'codex/b'],
  ['repository slug', 'store:9', 'codex/b'],
  ['branch case', 'shop:other', 'codex/FIX'],
]) {
  test('CLI prevents duplicate claims via ' + name, () => {
    const { run } = claimFixture();
    assert.equal(run(take).status, 0);
    assert.equal(run(['codex', item, branch]).status, 1);
  });
}

test('registry aliases also apply to legacy notes', () => {
  const { run } = claimFixture('- ' + new Date().toISOString() + ' agy | store | pull-9');
  assert.equal(run(take).status, 1);
});

test('first claim, renewal and reclaim ignore the same lane, but another working lane blocks renewal', () => {
  const note = '- ' + new Date().toISOString() + ' codex | shop | PR #9 | codex/fix | working';
  const expired = '- 2020-01-01T00:00Z codex | shop:9 | codex/fix | working';
  for (const initial of [note, expired + '\n' + note]) {
    const { run, file } = claimFixture(initial);
    assert.equal(run(take).status, 0);
    assert.equal(run(take).status, 0);
    writeFileSync(file, note.replace(' codex |', ' agy |') + '\n', { flag: 'a' });
    assert.equal(run(take).status, 1);
  }
});

for (const [owner, lane] of [['cos', 'claude'], ['codex', 'codex'], ['agy', 'agy']]) {
  test(owner + ' ignores its own notes and assignments addressed to it', () => {
    const hit = line => legacyConflict('- 2026-12-21 ' + line, 'shop:9', 'task/fix', clock, undefined, owner);
    assert.ok(!hit(lane + ' | shop:pr-9 | task/fix | claimed: my work'));
    const other = owner === 'agy' ? 'claude' : 'agy';
    assert.ok(!hit(other + ' | shop:pr-9 | FOR ' + owner.toUpperCase() + ': please fix'));
    assert.ok(hit(other + ' | shop:pr-9 | task/fix | claimed: active'));
  });
}

for (const state of ['done', 'released', 'MERGED abc1234', 'closed', 'review only', 'closed https://example.invalid/9']) {
  test('nonworking state skips item and branch: ' + state, () => {
    const line = '- 2026-12-21 claude | shop:pr-9 | codex/fix | ' + state;
    assert.ok(!matches(line));
    assert.ok(!legacyConflict(line, 'shop:8', 'codex/fix', clock));
  });
}

test('a detailed release clears a date-only claim for both other lanes', () => {
  const note = '- 2026-12-21 claude | shop:pr-322 | claude/workflow-tests | ';
  const claim = note + 'claimed: small fix round before merge';
  const release = note + 'released: MERGED a2fbd26c';
  for (const lane of ['agy', 'codex']) {
    const hit = text => legacyConflict(text, 'shop:322', lane + '/fix', clock, undefined, lane);
    assert.ok(hit(claim));
    assert.ok(!hit(claim + '\n' + release));
  }
});

test('completion details release the item and branch only for the lane that finished', () => {
  const claim = '- 2026-12-21 agy | shop:pr-9 | task/x | claimed: fix\n';
  for (const state of ['closed (#370)', 'merged - PR 9', 'merged abc1234', 'done: PR #9 merged (abc1234)',
    'released: MERGED ' + 'f'.repeat(40), 'done (71d1d881 pushed, checking CI)', 'done (#9 merged)', 'done: https://example.invalid/x/pull/9']) {
    const release = '- 2026-12-21 agy | shop:pr-9 | task/x | ' + state;
    const branch = text => legacyConflict(text, 'shop:other', 'task/x', clock);
    assert.ok(!matches(claim + release), state);
    assert.ok(!branch(claim + release), state);
    assert.ok(branch(claim + release.replace('agy', 'claude')), state);
  }
});

test('a done note releases the subject PRs and the listed branches of its own lane', () => {
  const note = '- 2026-12-21 agy | shop | ';
  const live = note + 'item 1: fix PR #368 gate failure | task/x | working\n'
    + note + 'item 2: PR #308 rebase + PR #350 | task/public-look, claude/thread | working\n';
  const done = note + 'item 2: PR #308 rebase (needed before PR #368) | task/public-look, claude/thread | done (308 dfac41ea; 350 draft skip confirmed)';
  const hit = (pr, branch, finish = done) => legacyConflict(live + finish, 'shop:' + pr, branch, clock, undefined, 'codex');
  assert.ok(hit(368, 'codex/a'));
  assert.ok(hit(350, 'codex/a', done.replace('needed before PR #368', '+ PR #350')));
  assert.ok(!hit(308, 'task/public-look'));
  assert.ok(!hit(308, 'claude/thread'));
  assert.ok(hit(308, 'codex/a', done.replace('agy', 'claude')));
  const both = note + 'item 2: PR #308 + #350 (needed before PR #368) | task/public-look | done';
  assert.ok(!hit(308, 'codex/a', both));
  assert.ok(!hit(350, 'codex/a', both));
  assert.ok(hit(368, 'codex/a', both));
  const rebase = both.replace('308 + #350', '308 rebase + PR #350');
  assert.ok(!hit(308, 'codex/a', rebase));
  assert.ok(!hit(350, 'codex/a', rebase));
  assert.ok(hit(368, 'codex/a', rebase));
  assert.ok(hit(350, 'codex/a', rebase.replace('agy', 'claude')));
  assert.ok(hit(350, 'codex/a', both.replace('agy', 'claude')));
});

for (const state of ['Done.', 'done ✅', 'done (bead1234, waiting on owner merge)', 'done (bead1234 pushed, no PR)',
  'closed (superseded by #370)', 'merged (squash)', 'done (CI green)', 'done (pushed 71d1d881)',
  'done (PR #368 bead1234, waiting on owner merge)', 'done (bead1234; CI green).', 'done, PR #368!',
  'done (https://example.invalid/pull/368, CI green)']) {
  test('finished state releases only that lane’s item and branch: ' + state, () => {
    const note = '- 2026-12-21 agy | shop | item 1: fix PR #9 gate failure | task/x | ';
    const live = note + 'working\n';
    for (const [item, branch] of [['shop:9', 'codex/other'], ['shop:other', 'task/x']]) {
      const blocks = end => legacyConflict(live + end, item, branch, clock);
      assert.ok(!blocks(note + state));
      assert.ok(blocks(note.replace('agy', 'claude') + state));
      assert.ok(blocks(note + state + ' still working'));
    }
  });
}

for (const state of ['done for now', 'done for today, resuming tomorrow', 'done with lint, tests next',
  'done (CI pending)', 'merged master in', 'closed 3/5', 'done (71d1d881 pushed, checking CI) still working',
  'done: PR #9 merged (abc1234) locally', 'done (merged main)', 'done: (abc1234', 'merged abc123',
  'done ' + 'a'.repeat(41), 'done-', 'released: complete', 'done: https://example.invalid/9 pending',
  'done (checked)', 'released: finished', 'done — 71d1d881', 'merged abc1234 after fixing lint',
  'done (bead1234 pushed, fixing lint)', 'done (bead1234, CI pending)', 'done (bead1234 pushed, checking CI)',
  'done (bead1234, waiting on owner)', 'done (bead1234 pushed, no)', 'closed (superseded by)', 'closed (superseded by 370)',
  'merged (squash pending)', 'done (CI green, tests next)', 'done waiting on owner merge', 'done pushed', 'done?',
  'done | still working', 'done' + ' '.repeat(8192) + 'for now']) {
  test('unrecognized state keeps the item and branch live: ' + state.slice(0, 64), () => {
    const note = '- 2026-12-21 agy | shop | item 1: fix PR #9 gate failure | task/x | ';
    for (const text of [note + 'working\n' + note + state, note + state]) {
      assert.ok(matches(text));
      assert.ok(legacyConflict(text, 'shop:other', 'task/x', clock));
    }
  });
}

test('progress notes keep the PR and branch reserved', () => {
  const note = '- 2026-12-21 agy | shop | item 1: fix PR #368 gate failure | task/x | ';
  for (const state of ['merged main in, tests running', 'done with tests, fixing lint', 'closed 2 of 5 findings', 'released the port lock',
    'done-ish', 'merged: main in, tests running', 'done (with tests, fixing lint)', 'released: the port lock',
    'done: tests, next lint', 'done (deadbeef) but CI red', 'done (abc1234 pushed, fixing lint)', 'done (1234567, 2 of 5 left)',
    'merged main into task/x', 'merged origin/main into this branch', 'done: docs, tests still running']) {
    const text = note + 'working\n' + note + state;
    assert.ok(legacyConflict(text, 'shop:368', 'codex/a', clock, undefined, 'codex'), state);
    assert.ok(legacyConflict(text, 'shop:other', 'task/x', clock, undefined, 'codex'), state);
  }
});

test('working notes reserve shorthand and plural PR references', () => {
  for (const work of ['fix PR 367', 'fix #367', 'fix PRs #367 and #368']) {
    const note = '- 2026-12-21 agy | shop | ' + work + ' | task/x | working';
    assert.ok(legacyConflict(note, 'shop:367', 'codex/a', clock), work);
    assert.equal(legacyConflict(note, 'shop:368', 'codex/a', clock), work.includes('368'));
  }
});

test('only item and branch fields reserve work, never numbers in reports', () => {
  for (const [id, prose] of [['15', '15 min watch'], ['1', '1,280 tests'], ['9', 'PR #9 and PR #8'],
    ['9', 'pr-9: status note'], ['9', 'PR #9, #8, #7'], ['9', 'watch 9/12/14'], ['9', 'checked codex/fix and #9']]) {
    assert.ok(!legacyConflict('- 2026-12-21 agy | shop | ' + prose, 'shop:' + id, 'codex/fix', clock), prose);
  }
  assert.ok(!matches('- 2026-12-21 agy | other:pr-9 | codex/fix | working'));
  assert.ok(matches('- 2026-12-21 03:05 claude | shop:pr/9 | claude/a | working: fixing'));
  assert.ok(matches('- 2026-12-21T06:58Z agy | shop | item 1: fix PR #9 | task/x | working'));
  const active = '- 2026-12-21 agy | shop:pr-9 | claude/a | working\n- 2026-12-21 agy | shop:pr-9 | claude/a | ';
  assert.ok(!matches(active + 'released: merged'));
  assert.ok(!matches(active + 'released'));
});

for (const lane of ['cos', 'codex']) {
  for (const [work, prs, branches] of [
    ['item 1: PR #367 demo seed data (...) | task/demo-data-fixes | working', [367], ['task/demo-data-fixes']],
    ['item 2: PR #308 rebase + PR #350 ... | task/public-look, claude/project-thread-j34atx | working',
      [308, 350], ['task/public-look', 'claude/project-thread-j34atx']],
    ['item 1: fix PR #368 gate failure and watch 300/... | ... | working', [368], []],
  ]) {
    test(lane + ' respects agy work: ' + work, () => {
      const note = '- 2026-12-21T06:58Z agy | shop | ' + work;
      const hit = (pr, branch = 'other/fix') => legacyConflict(note, 'shop:pr-' + pr, branch, clock, undefined, lane);
      for (const pr of prs) assert.ok(hit(pr));
      for (const branch of branches) assert.ok(hit(300, branch));
      assert.ok(!hit(300));
      assert.ok(!legacyConflict(note, 'shop:' + prs[0], 'task/other', clock, undefined, 'agy'));
    });
  }
}

for (const state of ['working', 'claimed', 'queued']) {
  test('only the state field can end a ' + state + ' note', () => {
    for (const prefix of ['merged main in', 'done with tests', 'FOR CODEX', 'review only']) {
      const note = `- 2026-12-21 agy | shop | ${prefix} PR #372 | task/a, task/b | ${state}: watch PR #300`;
      const hit = (text, pr, branch) => legacyConflict(text, 'shop:' + pr, branch, clock, undefined, 'codex');
      assert.ok(hit(note, 'pr-#372', 'codex/a'));
      assert.ok(hit(note, '300', 'task/b'));
      assert.ok(!hit(note, '300', 'codex/a'));
      const progress = note + '\n' + note.replace(state + ': watch', 'released: watch');
      assert.ok(hit(progress, '372', 'task/b'));
      const released = note + '\n' + note.replace(state + ': watch PR #300', 'released');
      assert.ok(!hit(released, '372', 'task/b'));
    }
  });
}

test('unmarked local timestamps use Eastern time regardless of reader TZ', () => {
  const file = new URL('../coord.mjs', import.meta.url).href;
  for (const TZ of ['UTC', 'Pacific/Auckland']) {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { legacyConflict } from '${file}';
      for (const [day, start] of [['2026-12-21', '15'], ['2026-07-21', '14']]) {
        const hit = ms => legacyConflict('- ' + day + ' 10:00 agy | shop | PR #9', 'shop:9', 'codex/a',
          new Date(Date.parse(day + 'T' + start + ':00Z') + ms));
        if (hit(-1) || !hit(0) || !hit(43199999) || hit(43200000)) process.exit(1);
      }
    `], { env: { ...process.env, TZ } });
    assert.equal(result.status, 0, result.stderr);
  }
});

test('long queue lines are bounded, control characters do not hide claims, append preserves all text', { timeout: 12000 }, () => {
  const odd = '- ' + new Date().toISOString() + ' agy | shop | PR #9 | working: ' + ' '.repeat(200000) + '\u2028notes';
  const late = '- 2026-12-21 agy | shop | ' + 'x'.repeat(200000) + ' | PR #9';
  assert.ok(!matches(late));
  assert.deepEqual(recentClaims(late, clock), [late]);
  const { run, file } = claimFixture(odd);
  assert.equal(run(take).status, 1);
  assert.equal(run(['codex', 'shop:10', 'codex/other']).status, 0);
  assert.ok(readFileSync(file, 'utf8').startsWith(odd + '\n'));
  assert.ok(matches('- 2026-12-21 agy | shop | PR #9 | working: \u2028text\rmore'));
});

test('claim diagnostics name a broken registry, lock or SQLite database', () => {
  for (const broken of ['projects.json', 'wiki/topics/owner-requests.md.lock', '.git/claims.sqlite']) {
    const { dir, run } = claimFixture();
    writeFileSync(join(dir, broken), 'not valid');
    const r = run(take);
    assert.equal(r.status, 1);
    assert.ok(r.stderr.includes(broken), r.stderr);
  }
});

test('coord can read the local queue outside Git', () => {
  const dir = mkdtempSync(join(tmpdir(), 'plain-'));
  assert.equal(sharedQueue(dir), join(dir, 'wiki/topics/owner-requests.md'));
});

test('a completed branch does not release a different item held by the same lane', () => {
  const note = '- 2026-12-21 agy | shop:pr-9';
  assert.ok(matches(note));
  const text = note + ' | task/a | working\n- 2026-12-21 agy | shop | PR #8 | task/b | done';
  assert.ok(legacyConflict(text, 'shop:9', 'task/b', clock));
  assert.ok(legacyConflict(text, 'shop:8', 'task/a', clock));
  assert.ok(!legacyConflict(text, 'shop:8', 'task/b', clock));
});

test('reservations report nothing reserved when the queue file is missing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'no-queue-'));
  copyFileSync(join(import.meta.dirname, '../coord.mjs'), join(dir, 'coord.mjs'));
  writeFileSync(join(dir, 'projects.json'), JSON.stringify({ projects: [] }));
  const { reservations: fresh } = await import(join(dir, 'coord.mjs'));
  assert.deepEqual(fresh()('o/shop', 7), { active: false, reserved: false });
  assert.deepEqual(reservations(join(dir, 'missing', 'projects.json'))('o/shop', 7), { active: false, reserved: false });
});
