import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reviewMarker } from '../pr-policy.mjs';
import { approve, inspect, mergeArgs, run, target } from '../gate/codex-fallback.mjs';

process.env.HARNESS_STEWARD_KEY_FILE = join(mkdtempSync(join(tmpdir(), 'fallback-')), 'key');
const projects = [{ id: 'shop', repos: ['acme/store'] }];
const ref = target('acme/store#7', projects);
const head = 'c'.repeat(40);
const base = 'a'.repeat(40);
const now = new Date('2026-12-21T11:00Z');
const claim = '- 2026-12-21T10:00Z codex | shop:7 | codex/fallback-store-7 | working';
const comment = (body, login = 'acme') => ({ author: { login }, body });
const review = (reviewer = 'gpt-6.3-astra') => comment(reviewMarker({
  commit: head, base: 'main', verdict: 'pass', scope: 'pass', reviewer,
}));
const audit = 'Security audit: pass (commit ' + head + ', base ' + base + ')\nReport: https://github.com/acme/store/pull/7#issuecomment-42';
const report = { ...comment('Security audit report: pass (commit ' + head + ', base ' + base + ')\nSummary: No findings.'), url: 'https://github.com/acme/store/pull/7#issuecomment-42' };
const body = [
  'Built by: Claude Code', 'Risk: no', '', '## Asked vs delivered', 'Asked:', '> "Fix the page."',
  'Delivered:', '- Fixed (answers: "Fix the page")', 'Not asked, suggested:', '- none',
  'Open questions for the owner:', '- none', 'Scope review: pass (Codex, gpt-6.3-astra)',
  'Security audit: see review comment.', '## pstack checklist', '- [x] poteto-mode loaded',
  '- [x] Design: small module', '- [x] deslop: removed two stray logs',
  '- [x] no-comments: deleted one narrating comment', '- [x] Independent review: Codex, gpt-6.3-astra, found nothing',
].join('\n');
const pr = {
  number: 7, url: 'https://github.com/acme/store/pull/7', body, state: 'OPEN', isDraft: false,
  mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: '', isCrossRepository: false,
  headRefName: 'claude/task', baseRefName: 'main', headRefOid: head, baseRefOid: base, autoMergeRequest: null,
  files: [{ path: 'src/page.ts' }], changedFiles: 1, additions: 4, deletions: 2,
  statusCheckRollup: [{ name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }],
  comments: [review(), comment(audit), report],
};
const check = (patch = {}, queue = claim) => inspect(ref, { ...pr, ...patch }, queue, { trusted: ['acme'] }, now);

test('only a registered PR with a live fallback lease can proceed', () => {
  assert.throws(() => target('outside/store#7', projects));
  assert.equal(check().state, 'ready', JSON.stringify(check()));
  for (const text of ['', claim.replace('10:00Z', '00:00Z').replace('21T','20T'),
    claim + '\n- 2026-12-21T10:30Z agy | store | PR #7',
    claim.replace('codex |', 'agy |'), claim + '\n' + claim.replace('working', 'released'),
    claim + '\n- 2026-12-21T10:30Z cos | store:pull-7 | claude/fix | working',
    claim + '\n- 2026-12-21T10:30Z cos | store:8 | claude/task | working']) {
    assert.ok(check({}, text).blocked.includes('claim'));
  }
});

test('bare, stale, untrusted, failed or missing audit evidence cannot pass', () => {
  assert.equal(check({ body: body.replace('see review comment.', 'pending') }).state, 'blocked');
  for (const c of [comment('Security audit: pending'), comment(audit.replace(head, base)),
    comment(audit.replace(base, head)), comment(audit, 'visitor'), comment(audit.replace('42', '41')), comment(audit.split('\n')[0])]) {
    assert.ok(check({ comments: [review(), c, report] }).blocked.includes('audit evidence'));
  }
  for (const text of ['unrelated', report.body.replace(head, base), report.body.split('\n')[0]]) {
    const comments = [review(), comment(audit), { ...report, body: text }];
    assert.ok(check({ comments }).blocked.includes('audit evidence'));
  }
  assert.equal(check({ comments: [...pr.comments, comment(audit.replace('pass', 'fail'))] }).state, 'blocked');
});

test('signed review must match this head and come from another family', () => {
  for (const reviewer of ['opus', 'unknown', 'opus-and-gpt']) {
    assert.ok(check({ comments: [review(reviewer), comment(audit)] }).blocked.includes('independent family'));
  }
  assert.equal(check({ body: body.replace('Claude Code', 'Codex') }).state, 'blocked');
  assert.equal(check({ headRefOid: base }).state, 'blocked');
});

test('drafts, unresolved reviews, incomplete data, changed eligibility and failing checks stop the loop', () => {
  for (const patch of [{ isDraft: true }, { state: 'CLOSED' }, { autoMergeRequest: {} }, { reviewDecision: 'CHANGES_REQUESTED' },
    { mergeStateStatus: 'BEHIND' }, { isCrossRepository: true }, { changedFiles: 2 }, { statusCheckRollup: [] },
    { statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }] }, { files: [{ path: 'gate/qa-gate.mjs' }] }]) {
    assert.equal(check(patch).state, 'blocked', JSON.stringify(patch));
  }
});

test('watch polls pending checks, returns on a blocker and never asks or merges', async () => {
  for (const last of [check(), check({ isDraft: true })]) {
    const states = [check({ statusCheckRollup: [{ status: 'IN_PROGRESS' }] }), last];
    const result = await run('watch', { read: () => states.shift(), sleep: async ms => assert.equal(ms, 30000) });
    assert.equal(result, last);
  }
});

test('only explicit approval and an unchanged second read submit the exact head once', async () => {
  const ready = { ...check(), body, source: pr.headRefName };
  for (const patch of [{ head: base }, { branch: 'dev' }, { base: head }, { state: 'blocked' }, { body: 'edited' }, { source: 'other' }]) {
    const states = [ready, { ...ready, ...patch }];
    assert.equal((await run('merge', { read: () => states.shift(), confirm: () => true })).state, 'changed');
  }
  assert.equal((await run('merge', { read: () => ready, confirm: () => false })).state, 'declined');
  assert.equal((await run('merge', { read: () => check({}, '') })).state, 'blocked');
  const calls = [];
  await run('merge', { read: () => ready, confirm: () => true, merge: h => calls.push(h) });
  assert.deepEqual(calls, [head]);
  await assert.rejects(run('auto', {}));
});

test('a flagged path needs a separate, current red-team result', () => {
  const files = [{ path: 'src/portal.ts' }];
  assert.ok(check({ files }).blocked.includes('red-team'));
  const reused = comment(audit.replace('Security audit', 'Red team'));
  assert.ok(check({ files, comments: [...pr.comments, reused] }).blocked.includes('red-team'));
  const distinct = { ...report, body: report.body.replace('Security audit', 'Red team'), url: report.url.replace('42', '43') };
  const comments = [...pr.comments, distinct, comment(reused.body.replace('42', '43'))];
  assert.ok(!check({ files, comments }).blocked.includes('red-team'));
});

test('merge command pins the exact PR and has no auto, admin or branch deletion flags', () => {
  assert.deepEqual(mergeArgs(ref, head), ['pr', 'merge', '7', '-R', 'acme/store', '--squash', '--match-head-commit', head]);
});

test('approval dialog shows the exact target, defaults to Cancel and fails closed', () => {
  const ready = check();
  for (const [status, stdout, allowed] of [[0, 'Merge\n', true], [0, 'Cancel', false], [1, 'Merge', false], [null, '', false]]) {
    assert.equal(approve('acme/store#7', ready, (bin, [flag, script, message]) => {
      assert.equal(bin, '/usr/bin/osascript');
      assert.equal(flag, '-e');
      assert.match(script, /default button "Cancel"/);
      for (const part of ['acme/store#7', 'main', head, base]) assert.ok(message.includes(part));
      return { status, stdout };
    }), allowed);
  }
});

test('ordinary handoff notes do not stop a fallback reservation', () => {
  for (const note of ['shop | FOR CODEX: PR #7', 'shop:7 | review only', 'shop | PR #7 | task/a | done', 'shop | watching 7 PRs']) {
    assert.equal(check({}, claim + '\n- 2026-12-21 claude | ' + note).state, 'ready');
  }
});
