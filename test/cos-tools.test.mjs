import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { capStatus, checkPstackList, checkState, DECISIONS, evaluatePr, loadConfig, publicBaseOf, riskOf, parsePrRef, rateWindow, renderPrCheck, repoFromRemote, resolveConfig, runPrCheck, runTool, stopRule, strongReviewWhy, workerModel } from '../cos-tools.mjs';
import { RISKY_PATH, builtBy, owedLineFor, ownerOverride, riskMark, riskRows, seniorReviewsOf, tierOf } from '../pr-policy.mjs';

const COS = fileURLToPath(new URL('../cos.mjs', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [COS, ...args], { encoding: 'utf8' });

const BODY = `Outcome: done.
Built by: Claude Code, Sonnet
Risk: no

## Asked vs delivered

Asked:
> "Fix the login page."

Delivered:
- Login fix (answers: "Fix the login page")

Not asked, suggested:
- none

Open questions for the owner:
- none

Scope review: pass (scope reviewer subagent, opus)

Code review: independent reviewer, Opus subagent, found nothing.
Security audit: no findings.
Phone screenshots at 375 and 390 are attached.

## pstack checklist
- [x] poteto-mode loaded
- [x] Design: one small module, no new layers
- [x] deslop: removed two stray logs
- [x] no-comments: deleted one narrating comment
- [x] Independent review: reviewer subagent, Opus, found nothing
`;
const LIST_REVIEW = /^- \[x\] Independent review:.*$/m;
const withoutListReview = (body) => body.replace(LIST_REVIEW, '');
const OK_CHECKS = [{ name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }, { context: 'vercel', state: 'SUCCESS' }];
const good = (over = {}) => ({ body: BODY, files: [{ path: 'app/page.tsx' }], statusCheckRollup: OK_CHECKS, ...over });
const failing = (r, name) => r.lines.find((l) => l.name === name && l.status === 'FAIL');

describe('pr-check', () => {
  const line = (r, name) => r.lines.find((l) => l.name === name);
  const sonnet = BODY.replace('Code review: independent reviewer, Opus subagent', 'Code review: independent reviewer, Sonnet subagent').replace('(scope reviewer subagent, opus)', '(scope reviewer subagent, sonnet)').replace('reviewer subagent, Opus, found nothing', 'reviewer subagent, Sonnet, found nothing');

  test('a large or risky diff needs an Opus review line (past merges: a 28-line auth change and a 328-line page, both Sonnet-only)', () => {
    assert.equal(riskOf({ additions: 20, deletions: 3 }, ['app/page.tsx']), null);
    assert.match(riskOf({ additions: 27, deletions: 1 }, ['lib/auth-actions.ts']), /row 2 access: lib\/auth-actions\.ts/);
    assert.equal(riskOf({ additions: 327, deletions: 1 }, ['app/status/page.tsx']), null, 'size alone is not risk');
    assert.match(strongReviewWhy({ additions: 327, deletions: 1 }, ['app/status/page.tsx']), /328 changed lines/, 'a large diff still needs a strong reviewer');
    assert.match(strongReviewWhy({ additions: 27, deletions: 1 }, ['lib/auth-actions.ts']), /risky paths \(row 2 access: lib\/auth-actions\.ts\)/);
    for (const f of ['db/migrations/0042.sql', 'lib/billing.ts', 'mc/auto-merge.mjs', 'lib/delete-account.ts']) assert.ok(riskOf({}, [f]), f);
    assert.equal(line(evaluatePr(good({ body: sonnet })), 'review-model').status, 'n/a', 'small and safe: Sonnet is enough');
    const auth = evaluatePr(good({ body: sonnet, additions: 27, deletions: 1, files: [{ path: 'lib/auth-actions.ts' }] }));
    assert.ok(failing(auth, 'review-model'));
    assert.match(line(auth, 'review-model').note, /Opus/, 'the error names the fix');
    assert.equal(line(evaluatePr(good({ additions: 400 })), 'review-model').status, 'pass', 'an Opus review line passes it');
    const scopeOnly = sonnet.replace('(scope reviewer subagent, sonnet)', '(scope reviewer subagent, opus)');
    assert.ok(failing(evaluatePr(good({ body: scopeOnly, additions: 400 })), 'review-model'), 'an Opus scope review is not the code review');
    const both = sonnet.replace(/^Code review:.*$/m, 'Independent review: Sonnet, instead of Gemini Pro');
    assert.ok(failing(evaluatePr(good({ body: both, additions: 400 })), 'review-model'), 'a weaker model named beside a strong one is not a strong review');
    const sameLine = sonnet.replace(/^Code review:.*$/m, 'Reviewers: thermo-nuclear subagent (Sonnet); Scope review: pass (scope subagent, Opus)');
    assert.ok(failing(evaluatePr(good({ body: sameLine, additions: 400 })), 'review-model'), 'an Opus scope verdict on the code review line does not count');
    const gemini = sonnet.replace(/^Code review:.*$/m, 'Independent review: Final Pro Code Reviewer (Gemini pro) on 0799bd1, PASS');
    assert.equal(line(evaluatePr(good({ body: gemini, additions: 400 })), 'review-model').status, 'pass', 'an Antigravity Gemini Pro review passes it');
    for (const m of ['Gemini 3 Pro', 'gemini-3.1-pro']) assert.equal(line(evaluatePr(good({ body: sonnet.replace(/^Code review:.*$/m, `Independent review: reviewer (${m})`), additions: 400 })), 'review-model').status, 'pass', m);
    const geminiScope = sonnet.replace(/^Code review:.*$/m, 'Reviewers: subagent (Sonnet); Scope review: pass (scope subagent, Gemini Pro)');
    assert.ok(failing(evaluatePr(good({ body: geminiScope, additions: 400 })), 'review-model'), 'a Gemini Pro scope verdict does not count');
    const flash = sonnet.replace(/^Code review:.*$/m, 'Independent review: reviewer (Gemini flash)');
    assert.ok(failing(evaluatePr(good({ body: flash, additions: 400 })), 'review-model'), 'Gemini Flash is not a strong reviewer');
    const outOfUsage = sonnet.replace(/^Code review:.*$/m, 'Independent review: Sonnet subagent (Opus was out of usage)');
    assert.ok(failing(evaluatePr(good({ body: outOfUsage, additions: 400 })), 'review-model'), '"Opus was out of usage" is not an Opus review');
    for (const ok of ['Independent review: Opus, which is thorough', 'Reviewed by Opus - not blocking', 'Scope review: pass (x, Sonnet); Code review: Opus subagent']) {
      assert.equal(line(evaluatePr(good({ body: sonnet.replace(/^Code review:.*$/m, ok), additions: 400 })), 'review-model').status, 'pass', ok);
    }
    for (const f of ['middleware.ts', 'lib/session.ts', 'lib/jwt.ts', '.env.example']) assert.ok(riskOf({}, [f]), f);
  });

  test('open owner questions fail on a public or undeclared base and only flag on a non-public one (past public merges went live with them)', () => {
    const asked = BODY.replace('Open questions for the owner:\n- none', 'Open questions for the owner:\n- If the owner and staff set the same switch differently, who wins?');
    assert.equal(line(evaluatePr(good()), 'owner-questions').status, 'pass');
    assert.ok(failing(evaluatePr(good({ body: asked, baseRefName: 'main' })), 'owner-questions'), 'undeclared counts as public');
    assert.ok(failing(evaluatePr(good({ body: asked }), { publicBase: true }), 'owner-questions'));
    const flagged = evaluatePr(good({ body: asked }), { publicBase: false });
    assert.equal(line(flagged, 'owner-questions').status, 'FLAG');
    assert.equal(flagged.ok, true);
  });

  test('publicBaseOf reads the base branch from projects.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pub-'));
    const reg = join(dir, 'projects.json');
    writeFileSync(reg, JSON.stringify({ projects: [{ id: 'a', repos: ['me/site'], public: { branches: ['main'] } }, { id: 'b', repos: ['me/tool'], public: { branches: [] } }] }));
    assert.equal(publicBaseOf('Me/Site', 'main', reg), true);
    assert.equal(publicBaseOf('me/site', 'dev', reg), false);
    assert.equal(publicBaseOf('me/tool', 'main', reg), false);
    assert.equal(publicBaseOf('me/other', 'main', reg), null);
    assert.equal(publicBaseOf('me/site', 'main', join(dir, 'missing.json')), null);
    rmSync(dir, { recursive: true, force: true });
  });

  test('a clean PR passes every line', () => {
    const r = evaluatePr(good());
    assert.equal(r.ok, true, JSON.stringify(r.lines));
  });

  test('missing, queued and in-progress checks never pass (the old .conclusion // PENDING bug)', () => {
    assert.equal(checkState({ status: 'IN_PROGRESS', conclusion: null }), 'pending');
    assert.equal(checkState({ status: 'QUEUED' }), 'pending');
    assert.equal(checkState({ status: 'COMPLETED' }), 'fail', 'completed with no conclusion is not success');
    assert.equal(checkState({ status: 'COMPLETED', conclusion: 'FAILURE' }), 'fail');
    assert.equal(checkState({ state: 'PENDING' }), 'pending');
    assert.equal(checkState({}), 'fail');
    assert.ok(failing(evaluatePr(good({ statusCheckRollup: [...OK_CHECKS, { name: 'e2e', status: 'IN_PROGRESS', conclusion: '' }] })), 'checks'));
    assert.ok(failing(evaluatePr(good({ statusCheckRollup: [] })), 'checks'), 'no checks at all is not a pass');
    assert.ok(failing(evaluatePr(good({ statusCheckRollup: undefined })), 'checks'));
    assert.equal(evaluatePr(good({ statusCheckRollup: [] }), { allowNoChecks: true }).ok, true);
    assert.match(evaluatePr(good({ statusCheckRollup: [] })).lines.find((l) => l.name === 'checks').note, /--allow-no-checks/, 'a repo with no CI is told how to pass, not dropped silently');
    for (const deny of ['Review: none, Opus not used', 'Reviewer: skipped (Sonnet unavailable)']) {
      const body = good().body.split('\n').filter((l) => !/review/i.test(l) || /scope review/i.test(l)).concat(deny).join('\n');
      assert.ok(failing(evaluatePr(good({ body })), 'reviewer') || !evaluatePr(good({ body })).ok, `"${deny}" is not a review`);
    }
  });

  test('fails without an Asked vs delivered section or a passing scope review', () => {
    const noSection = evaluatePr(good({ body: 'Reviewer: Opus subagent.\nSecurity audit: no findings.' }));
    assert.ok(failing(noSection, 'asked-vs-delivered'));
    assert.ok(failing(noSection, 'scope-check'));
    const badVerdict = evaluatePr(good({ body: BODY.replace('Scope review: pass', 'Scope review: fail') }));
    assert.ok(failing(badVerdict, 'scope-check'));
    assert.equal(badVerdict.lines.find((l) => l.name === 'asked-vs-delivered').status, 'pass');
  });

  test('fails when no reviewer or no Security audit line', () => {
    assert.ok(failing(evaluatePr(good({ body: withoutListReview(BODY.replace(/^Code review:.*$/m, '')) })), 'reviewer'));
    assert.ok(failing(evaluatePr(good({ body: BODY.replace(/^Security audit:.*$/m, '') })), 'security-audit'));
  });

  test('flags, but does not fail, UI changes without 375 and 390 screenshots', () => {
    const r = evaluatePr(good({ body: BODY.replace(/^Phone screenshots.*$/m, '') }));
    assert.equal(r.ok, true);
    assert.equal(r.lines.find((l) => l.name === 'phone-shots').status, 'FLAG');
    assert.equal(evaluatePr(good({ body: BODY.replace(/^Phone screenshots.*$/m, ''), files: [{ path: 'src/api.ts' }] })).lines.find((l) => l.name === 'phone-shots').status, 'n/a');
  });

  test('red-team line only flags, never fails (RISKY_PATH or REDTEAM_PATH match)', () => {
    assert.equal(line(evaluatePr(good()), 'red-team').status, 'n/a');
    const tok = evaluatePr(good({ files: [{ path: 'lib/token.ts' }, { path: 'app/page.tsx' }] }));
    assert.equal(line(tok, 'red-team').status, 'FLAG');
    assert.match(line(tok, 'red-team').note, /matches 1 paths: run the red-team skill in diff mode \(15 min\) before the merge ask/);
    assert.match(line(tok, 'red-team').note, /Antigravity:.*skills\/red-team\/SKILL\.md/);
    const both = evaluatePr(good({ files: [{ path: 'lib/auth.ts' }, { path: 'lib/token.ts' }] }));
    assert.match(line(both, 'red-team').note, /matches 2 paths/);
    assert.equal(both.lines.some((l) => l.name === 'red-team' && l.status === 'FAIL'), false);
    assert.equal(evaluatePr(good({ files: [{ path: 'lib/details.ts' }] })).lines.find((l) => l.name === 'red-team').status, 'n/a');
  });

  test('all-skipped or all-neutral checks do not pass; neutral beside a success does', () => {
    const skipped = [{ name: 'a', status: 'COMPLETED', conclusion: 'SKIPPED' }, { name: 'b', status: 'COMPLETED', conclusion: 'NEUTRAL' }];
    assert.ok(failing(evaluatePr(good({ statusCheckRollup: skipped })), 'checks'));
    assert.equal(evaluatePr(good({ statusCheckRollup: skipped }), { allowNoChecks: true }).ok, true);
    assert.equal(evaluatePr(good({ statusCheckRollup: [...OK_CHECKS, ...skipped] })).ok, true);
  });

  test('a closed or merged PR never passes', () => {
    assert.equal(evaluatePr(good({ state: 'OPEN' })).ok, true);
    for (const state of ['CLOSED', 'MERGED']) {
      const r = evaluatePr(good({ state }));
      assert.equal(r.ok, false);
      assert.match(r.lines.find((l) => l.name === 'state').note, /PR is not open/);
    }
  });

  test('negated reviewer lines do not count', () => {
    for (const line of ['Code review: none ran, Opus reviewer pending.', 'Reviewed by Opus: not reviewed yet.', 'No review by a subagent.', 'Independent review (Opus) pending', 'Review: waiting on a different model']) {
      assert.ok(failing(evaluatePr(good({ body: withoutListReview(BODY.replace(/^Code review:.*$/m, line)) })), 'reviewer'), line);
    }
    assert.equal(evaluatePr(good({ body: BODY.replace(/^Code review:.*$/m, 'Code review: Opus subagent, no findings.') })).ok, true);
  });

  test('a line that only names the scope review is not the independent code review', () => {
    for (const line of ['Reviewers: scope review by Opus', 'Scope review by Opus subagent', 'Reviewers: scope reviewer (sonnet)']) {
      const body = withoutListReview(BODY.replace(/^Code review:.*$/m, line).replace(/^Scope review:.*$/m, ''));
      assert.ok(failing(evaluatePr(good({ body })), 'reviewer'), line);
    }
    const both = BODY.replace(/^Code review:.*$/m, 'Reviewers: code review by Opus subagent; scope review by Sonnet');
    assert.equal(evaluatePr(good({ body: both })).lines.find((l) => l.name === 'reviewer').status, 'pass');
  });

  test('prints the Asked-vs-delivered section, capped, so the hub can read it from the output', () => {
    const lines = [];
    runPrCheck(['me/app#7'], { fetchPr: () => good({ body: `${BODY.replace('Scope review:', '## Checks\\n\\nScope review:')}` }), out: (l) => lines.push(l) });
    assert.match(lines[0], /Asked vs delivered/);
    assert.match(lines[0], /> "Fix the login page\."/);
    const fenced = lines[0].split('--- BEGIN worker-written PR text')[1];
    assert.doesNotMatch(fenced, /Security audit|Phone screenshots/, 'stops at the end of the section');
    assert.match(fenced, /--- END worker-written PR text ---\s*$/);
    const inner = fenced.split('\n').slice(1, -1);
    assert.ok(inner.length > 0 && inner.every((l) => l.startsWith('| ') || l.startsWith('(... cut')), 'every quoted line is prefixed, so it cannot pass for a check line');
    const long = { body: `## Asked vs delivered\n\n${Array.from({ length: 100 }, (_, i) => `- item ${i}`).join('\n')}\n` };
    const text = renderPrCheck('x#1', evaluatePr(long), long.body);
    assert.match(text, /cut at 60 lines/);
    assert.ok(text.split('\n').length < 90);
    assert.doesNotMatch(text, /item 99/);
  });

  test('--registry is parsed with its value, not left as the PR number', () => {
    const lines = [];
    assert.equal(runPrCheck(['--registry', '/tmp/p.json', 'me/app#7'], { fetchPr: (ref) => (lines.push(ref), good()), out: () => {} }), 0);
    assert.deepEqual(lines, [{ repo: 'me/app', number: 7 }]);
    assert.equal(runTool('cap', ['--registry', '/tmp/p.json', '--working', '1'], { out: () => {} }), 0);
  });

  test('parses PR refs and remotes', () => {
    assert.deepEqual(parsePrRef('me/app#12'), { repo: 'me/app', number: 12 });
    assert.deepEqual(parsePrRef('12', 'me/app'), { repo: 'me/app', number: 12 });
    assert.throws(() => parsePrRef('nope'));
    assert.equal(repoFromRemote('https://github.com/me/app.git'), 'me/app');
    assert.equal(repoFromRemote(['git', 'github.com:me/app.git'].join('@')), 'me/app');
  });

  test('runPrCheck uses the injected fetcher, passes the repo, and exits non-zero on fail', () => {
    const seen = [];
    const lines = [];
    const code = runPrCheck(['me/app#7'], { fetchPr: (ref) => (seen.push(ref), good()), out: (l) => lines.push(l) });
    assert.equal(code, 0);
    assert.deepEqual(seen, [{ repo: 'me/app', number: 7 }]);
    assert.match(lines[0], /^pr-check me\/app#7: PASS/);
    assert.match(lines[0], /merging stays the hub's act/);
    const bad = [];
    assert.equal(runPrCheck(['7', '-R', 'me/app'], { fetchPr: () => good({ statusCheckRollup: [{ name: 'ci', status: 'IN_PROGRESS' }] }), out: (l) => bad.push(l) }), 1);
    assert.match(bad.join('\n'), /FAIL/);
    assert.match(bad.join('\n'), /not completed: ci/);
    assert.equal(runPrCheck(['7'], { fetchPr: () => good(), originOf: () => null, err: () => {} }), 2, 'no repo to ask about');
    assert.equal(runPrCheck(['7', '-R', 'me/app'], { fetchPr: () => { throw new Error('gh down'); }, err: () => {} }), 2);
  });

  test('the command works from a fixture file, with exit codes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'prcheck-'));
    const okFile = join(dir, 'ok.json');
    const badFile = join(dir, 'bad.json');
    writeFileSync(okFile, JSON.stringify(good()));
    writeFileSync(badFile, JSON.stringify(good({ statusCheckRollup: [{ name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' }] })));
    const a = run('pr-check', '5', '--fixture', okFile);
    assert.equal(a.status, 0, a.stderr);
    assert.match(a.stdout, /PASS/);
    const b = run('pr-check', '5', '--fixture', badFile);
    assert.equal(b.status, 1);
    assert.match(b.stdout, /checks: FAIL - failing: ci/);
  });
});

describe('pstack checklist', () => {
  const LIST = BODY.slice(BODY.indexOf('## pstack checklist'));
  const lineOf = (re) => LIST.split('\n').find((l) => re.test(l));
  const edit = (re, to) => LIST.replace(lineOf(re), to);

  test('a full checklist passes, at any heading level and case', () => {
    assert.deepEqual(checkPstackList(LIST), { ok: true, problems: [] });
    assert.equal(checkPstackList(LIST.replace('## pstack checklist', '### PStack Checklist')).ok, true);
    assert.equal(checkPstackList(LIST.replaceAll('- [x]', '* [X]')).ok, true);
  });

  test('each of the five items fails when missing, naming it', () => {
    for (const [name, re] of [['poteto-mode loaded', /poteto-mode loaded/], ['Design', /Design:/], ['deslop', /^- \[x\] deslop:/], ['no-comments', /no-comments:/], ['Independent review', /Independent review/]]) {
      const r = checkPstackList(edit(re, ''));
      assert.equal(r.ok, false, name);
      assert.match(r.problems[0], new RegExp(`"${name}" is missing`));
    }
    assert.match(checkPstackList('Nothing here.').problems[0], /No "## pstack checklist" section/);
    assert.equal(evaluatePr(good({ body: BODY.replace(LIST, '') })).lines.find((l) => l.name === 'pstack-checklist').status, 'FAIL');
  });

  test('unticked items fail', () => {
    const r = checkPstackList(edit(/deslop:/, '- [ ] deslop: removed two stray logs'));
    assert.match(r.problems[0], /"deslop" is not ticked/);
    assert.match(checkPstackList(edit(/Design:/, '- Design: a plain bullet')).problems[0], /"Design" is not ticked/);
  });

  test('placeholder, empty and pending text fails', () => {
    for (const text of ['<what the design was>', '', 'pending', 'none', 'TBD']) {
      const r = checkPstackList(edit(/Design:/, `- [x] Design: ${text}`));
      assert.equal(r.ok, false, text);
      assert.match(r.problems[0], /"Design" has no real text/, text);
    }
    assert.match(checkPstackList(edit(/Independent review/, '- [x] Independent review: <reviewer, model>')).problems[0], /no real text/);
  });

  test('honest nothing-to-report values pass', () => {
    for (const [re, line] of [[/deslop:/, '- [x] deslop: none found'], [/no-comments:/, '- [x] no-comments: no findings'], [/deslop:/, '- [x] deslop: nothing to change'], [/Design:/, '- [x] Design: n/a, docs only']]) {
      assert.deepEqual(checkPstackList(edit(re, line)), { ok: true, problems: [] }, line);
    }
  });

  test('a skill item that says it did not run fails', () => {
    for (const [name, re] of [['deslop', /deslop:/], ['no-comments', /no-comments:/]]) {
      for (const text of ['n/a', 'skipped', 'did not run', 'not run', 'pending']) {
        const r = checkPstackList(edit(re, `- [x] ${name}: ${text}`));
        assert.equal(r.ok, false, `${name}: ${text}`);
        assert.match(r.problems[0], new RegExp(`"${name}"`));
      }
    }
    assert.match(checkPstackList(edit(/deslop:/, '- [x] deslop: skipped, no time')).problems[0], /"deslop" says the skill did not run/);
  });

  test('"poteto-mode loaded" followed by a negation fails', () => {
    for (const tail of [' - no, forgot', ' not loaded', ': never loaded', ' (forgot)']) {
      const r = checkPstackList(edit(/poteto-mode loaded/, `- [x] poteto-mode loaded${tail}`));
      assert.equal(r.ok, false, tail);
      assert.match(r.problems[0], /"poteto-mode loaded"/);
    }
    assert.equal(checkPstackList(edit(/poteto-mode loaded/, '- [x] poteto-mode loaded, via the Skill tool')).ok, true);
  });

  test('the review item needs an actual model word', () => {
    for (const text of ['a subagent looked', 'pstack', 'different model', 'a colleague']) {
      assert.match(checkPstackList(edit(/Independent review/, `- [x] Independent review: ${text}`)).problems[0], /names no reviewer model/, text);
    }
    for (const text of ['Opus, pending', 'Opus: none', 'Sonnet, not run']) {
      assert.equal(checkPstackList(edit(/Independent review/, `- [x] Independent review: ${text}`)).ok, false, text);
    }
    for (const text of ['Opus subagent, nothing found yet', 'GPT via codex, two findings fixed', 'Haiku']) {
      assert.equal(checkPstackList(edit(/Independent review/, `- [x] Independent review: ${text}`)).ok, true, text);
    }
  });

  test('review lines that report no findings are real reviews', () => {
    for (const text of ['thermo-nuclear subagent, opus; found none', 'opus subagent; findings: none', 'Opus reviewer found no blockers, follow-ups none']) {
      assert.deepEqual(checkPstackList(edit(/Independent review/, `- [x] Independent review: ${text}`)), { ok: true, problems: [] }, text);
    }
  });

  test('review negations fail', () => {
    for (const text of ['Opus, yet to run', 'not done, Opus later', 'none, but Opus will look', 'todo: Opus', 'Opus - reviewer: none', 'Opus reviews: none']) {
      assert.equal(checkPstackList(edit(/Independent review/, `- [x] Independent review: ${text}`)).ok, false, text);
    }
  });

  test('skill items reject negations and accept nothing-to-report', () => {
    for (const [name, re] of [['deslop', /deslop:/], ['no-comments', /no-comments:/]]) {
      for (const text of ['no', 'no, forgot', 'not yet', 'will run later', 'later', 'forgot', 'not needed', 'no time']) {
        assert.equal(checkPstackList(edit(re, `- [x] ${name}: ${text}`)).ok, false, `${name}: ${text}`);
      }
      for (const text of ['no findings', 'nothing to change', 'none found', 'no slop found']) {
        assert.equal(checkPstackList(edit(re, `- [x] ${name}: ${text}`)).ok, true, `${name}: ${text}`);
      }
    }
  });

  test('"poteto-mode loaded: false" and "nope" fail', () => {
    for (const tail of [': false', ' nope', ' - false']) {
      assert.equal(checkPstackList(edit(/poteto-mode loaded/, `- [x] poteto-mode loaded${tail}`)).ok, false, tail);
    }
  });

  test('the review item must name a model and not be a negation', () => {
    assert.match(checkPstackList(edit(/Independent review/, '- [x] Independent review: a colleague looked')).problems[0], /names no reviewer model/);
    assert.match(checkPstackList(edit(/Independent review/, '- [x] Independent review: Opus, not yet reviewed')).problems[0], /says no review happened$/);
    assert.match(checkPstackList(edit(/Independent review/, '- [x] Independent review: Opus: none')).problems[0], /says no review happened/);
    assert.equal(checkPstackList(edit(/Independent review/, '- [x] Independent review: Sonnet subagent, one finding fixed')).ok, true);
  });

  test('a checklist shown inside a fence is ignored, and the section ends at the next heading', () => {
    assert.equal(checkPstackList('```\n' + LIST + '\n```').ok, false);
    assert.equal(checkPstackList(`${LIST.replace('- [x] no-comments: deleted one narrating comment\n', '')}\n## Notes\n- [x] no-comments: elsewhere\n`).ok, false);
  });

  test('pr-check prints the line with the first problem', () => {
    const r = evaluatePr(good({ body: BODY.replace(lineOf(/no-comments:/), '- [ ] no-comments: deleted one narrating comment') }));
    const line = r.lines.find((l) => l.name === 'pstack-checklist');
    assert.equal(line.status, 'FAIL');
    assert.match(line.note, /"no-comments" is not ticked/);
    assert.equal(r.ok, false);
  });
});

describe('stop-rule', () => {
  const cfg = resolveConfig(null);
  test('under the limits is ok', () => assert.equal(stopRule({ all: 40, fable: 50 }, cfg).decision, DECISIONS.ok));
  test('all-models 85 or Fable 90 drops to 2 workers', () => {
    assert.equal(stopRule({ all: 85, fable: 0 }, cfg).decision, 'drop-to-2-workers-finish-open');
    assert.equal(stopRule({ all: 84, fable: 90 }, cfg).decision, 'drop-to-2-workers-finish-open');
    assert.equal(stopRule({ all: 84, fable: 89 }, cfg).decision, 'ok');
  });
  test('95 on either window means finish reviews only', () => {
    assert.equal(stopRule({ all: 95, fable: 0 }, cfg).decision, 'no-new-turns-finish-reviews');
    assert.equal(stopRule({ all: 10, fable: 96 }, cfg).decision, 'no-new-turns-finish-reviews');
    assert.equal(stopRule({ all: 10, fable: 10, fiveHour: 95 }, cfg).decision, 'no-new-turns-finish-reviews');
  });
  test('the 5-hour window uses the same soft threshold', () => {
    assert.equal(stopRule({ all: 10, fable: 10, fiveHour: 85 }, cfg).decision, 'drop-to-2-workers-finish-open');
    assert.equal(stopRule({ all: 10, fable: 10, fiveHour: 80 }, cfg).decision, 'ok');
  });
  test('the soft stop only lasts until softStopBefore; the hard stop never lapses', () => {
    const c = resolveConfig({ softStopBefore: '2026-11-11T06:00:00-05:00' });
    assert.equal(stopRule({ all: 90, fable: 0, now: '2026-11-10T20:00:00-05:00' }, c).decision, 'drop-to-2-workers-finish-open');
    assert.equal(stopRule({ all: 90, fable: 0, now: '2026-11-11T07:00:00-05:00' }, c).decision, 'ok');
    assert.equal(stopRule({ all: 96, fable: 0, now: '2026-11-11T07:00:00-05:00' }, c).decision, 'no-new-turns-finish-reviews');
    assert.equal(stopRule({ all: 90, fable: 0, now: '2026-11-11T07:00:00-05:00' }, cfg).decision, 'drop-to-2-workers-finish-open', 'no deadline configured: always applies');
  });
  test('a time of day two days early is not mistaken for before the deadline; a bare hour is refused', () => {
    const c = resolveConfig({ softStopBefore: '2026-11-12T06:00:00-05:00' });
    assert.equal(stopRule({ all: 90, fable: 0, now: '2026-11-14T07:00:00-05:00' }, c).decision, 'ok', 'two days past the deadline');
    assert.equal(stopRule({ all: 90, fable: 0, now: '2026-11-10T07:00:00-05:00' }, c).decision, 'drop-to-2-workers-finish-open', 'two days before');
    assert.equal(stopRule({ all: 90, fable: 0 }, resolveConfig({ softStopBefore: '2020-01-01T00:00:00Z' })).decision, 'ok', 'now defaults to the real time: past deadline');
    assert.equal(stopRule({ all: 90, fable: 0 }, resolveConfig({ softStopBefore: '2999-01-01T00:00:00Z' })).decision, 'drop-to-2-workers-finish-open', 'now defaults to the real time: before deadline');
    const err = [];
    assert.equal(runTool('stop-rule', ['--all', '90', '--now', '7'], { err: (l) => err.push(l) }), 2);
    assert.match(err[0], /--now must be an ISO time/);
    assert.equal(runTool('stop-rule', ['--all', '90', '--hour', '7'], { out: () => {}, err: () => {} }), 0, 'the old flag is just ignored');
  });
  test('thresholds come from the config; flags that are not numbers are refused', () => {
    const c = resolveConfig({ stopAllModels: 70, stopFable: 75, hardStop: 80 });
    assert.equal(stopRule({ all: 70, fable: 0 }, c).decision, 'drop-to-2-workers-finish-open');
    assert.equal(stopRule({ all: 80, fable: 0 }, c).decision, 'no-new-turns-finish-reviews');
    const out = [];
    assert.equal(runTool('stop-rule', ['--all', 'lots'], { out: (l) => out.push(l), err: () => {} }), 2);
    assert.equal(runTool('stop-rule', [], { err: () => {} }), 2);
    assert.equal(runTool('stop-rule', ['--all', '90', '--fable', '10'], { out: (l) => out.push(l) }), 0);
    assert.match(out[0], /^drop-to-2-workers-finish-open: /);
  });
  test('reads cos.config.json from a file', () => {
    const f = join(mkdtempSync(join(tmpdir(), 'cosconf-')), 'c.json');
    writeFileSync(f, JSON.stringify({ stopAllModels: 50 }));
    const out = [];
    runTool('stop-rule', ['--all', '55', '--fable', '0'], { out: (l) => out.push(l), configFile: f });
    assert.match(out[0], /^drop-to-2/);
  });
});

describe('rate', () => {
  test('percent per worker-hour and worker-hours left', () => {
    const r = rateWindow(10, 16, 6, { targetLow: 90, targetHigh: 97 });
    assert.equal(r.perHour, 1);
    assert.equal(r.toLow, 74);
    assert.equal(r.toHigh, 81);
    assert.equal(rateWindow(10, 95, 5).toLow, 0, 'already past the target');
    assert.equal(rateWindow(10, 10, 5).toLow, null, 'no movement: cannot estimate');
  });
  test('prints both windows', () => {
    const out = [];
    assert.equal(runTool('rate', ['--start-all', '33', '--start-fable', '0', '--now-all', '39', '--now-fable', '6', '--worker-hours', '6'], { out: (l) => out.push(l) }), 0);
    assert.match(out[0], /^all-models: 1\.0% per worker-hour; worker-hours left to 90%: 51\.0, to 97%: 58\.0$/);
    assert.match(out[1], /^fable: 1\.0% per worker-hour; worker-hours left to 90%: 84\.0, to 97%: 91\.0$/);
    assert.equal(runTool('rate', ['--start-all', '1'], { err: () => {} }), 2);
    assert.equal(runTool('rate', ['--start-all', '1', '--start-fable', '1', '--now-all', '2', '--now-fable', '2', '--worker-hours', '0'], { err: () => {} }), 2);
  });
});

describe('cap and worker-model', () => {
  test('defaults keep today\'s behaviour: cap 3, no model switching', () => {
    const cfg = resolveConfig(null);
    assert.equal(cfg.maxWorkers, 3);
    assert.equal(workerModel('builder', cfg), null);
    assert.deepEqual(capStatus({ working: 2 }, cfg), { cap: 3, working: 2, canStart: 1, usageFirst: false });
  });
  test('at or past the cap means a usage check first, not a refusal', () => {
    assert.deepEqual(capStatus({ working: 3 }), { cap: 3, working: 3, canStart: 0, usageFirst: true });
    assert.equal(capStatus({ working: 5 }).canStart, 0);
    assert.equal(capStatus({ working: 1, want: 3 }).usageFirst, true);
    assert.equal(capStatus({ working: 1, want: 2 }).usageFirst, false);
    assert.equal(capStatus({ working: 2 }, resolveConfig({ maxWorkers: 5 })).canStart, 3);
  });
  test('roleModels win, an explicit null opts a role out, workerModelAfterStart is the fallback', () => {
    const cfg = resolveConfig({ roleModels: { builder: 'model-x', reviewer: null }, workerModelAfterStart: 'model-y' });
    assert.equal(workerModel('builder', cfg), 'model-x');
    assert.equal(workerModel('reviewer', cfg), null);
    assert.equal(workerModel('other', cfg), 'model-y');
  });
  test('the commands print the answer', () => {
    const f = join(mkdtempSync(join(tmpdir(), 'cosconf-')), 'c.json');
    writeFileSync(f, JSON.stringify({ maxWorkers: 4, roleModels: { builder: 'model-x' } }));
    const out = [];
    runTool('cap', ['--working', '4', '--json'], { out: (l) => out.push(l), configFile: f });
    assert.deepEqual(JSON.parse(out[0]), { cap: 4, working: 4, canStart: 0, usageFirst: true });
    runTool('worker-model', ['builder'], { out: (l) => out.push(l), configFile: f });
    runTool('worker-model', ['qa'], { out: (l) => out.push(l), configFile: f });
    assert.deepEqual(out.slice(1), ['model-x', 'none']);
    assert.equal(run('worker-model', 'builder').stdout.trim(), 'none', 'no cos.config.json in the repo: never switch');
  });
  test('bad config is refused with a clear message', () => {
    assert.throws(() => resolveConfig({ maxWorkers: -1 }), /maxWorkers/);
    assert.throws(() => resolveConfig({ roleModels: { a: 3 } }), /roleModels\.a/);
    assert.throws(() => resolveConfig({ typo: 1 }), /unknown key/);
    assert.throws(() => resolveConfig({ hardStop: 101 }), /hardStop/);
    assert.equal(loadConfig('/nonexistent/cos.config.json').maxWorkers, 3);
  });
});

describe('always-loaded text stays short, each rule in one place', async () => {
  const { existsSync: exists, readFileSync: read } = await import('node:fs');
  const root = new URL('..', import.meta.url);
  const text = (p) => read(new URL(p, root), 'utf8');
  const inStarter = !exists(new URL('make-starter.mjs', root));
  const { NEVER_SHIP } = inStarter ? { NEVER_SHIP: [] } : await import('../make-starter.mjs');
  const covered = (f) => NEVER_SHIP.some((n) => (n.path.endsWith('/') ? f.startsWith(n.path) : n.path === f));

  test('size budget of the cos skill', () => {
    assert.ok(Buffer.byteLength(text('skills/cos/SKILL.md')) <= 17 * 1024, 'the cos skill grew past 17 KB; move detail to reference.md');
  });

  test('duplicated rules live in one place', () => {
    const skill = text('skills/cos/SKILL.md');
    assert.doesNotMatch(skill, /150 lines/, 'reviewer sizing lives in pr-policy.mjs, which pr-check enforces');
    assert.match(text('pr-policy.mjs'), /^export const RISKY_LINES = 150;$/m);
    assert.doesNotMatch(skill, /never end a turn with a status-only message/i, 'turn-end rule is in global/CLAUDE.md only');
    assert.match(text('global/CLAUDE.md'), /COMPLETED and successful/);
    assert.match(text('global/CLAUDE.md'), /git remote get-url origin/);
    assert.match(text('global/CLAUDE.md'), /six-phase `security-audit` skill only when the owner asks or before a project first goes public/);
    const review = text('skills/senior-review/SKILL.md');
    assert.match(review, /Both directions count: a check that passes a bad case, and a check that\s+refuses or stops normal work/);
    assert.doesNotMatch(review + skill, /fail-closed/i, 'a fail-closed finding can block a review');
    assert.match(skill, /relayed between sessions doesn't count/);
    assert.match(skill, /Never switch any session\s+out of auto mode/);
    assert.match(skill, /reference\.md/);
  });

  test('the new files ship in the starter, and the real config does not', { skip: inStarter && 'a starter has no generator' }, () => {
    for (const f of ['cos-tools.mjs', 'cos.config.example.json', 'skills/cos/reference.md', 'test/cos-tools.test.mjs']) assert.equal(covered(f), false, f);
    assert.match(text('.gitignore'), /^cos\.config\.json$/m);
  });
});

describe('risk test and senior review', () => {
  const line = (r, name) => r.lines.find((l) => l.name === name);
  const HEAD = 'c'.repeat(40);
  const TRUSTED = { trusted: ['acme'] };
  const by = (login, body) => ({ author: { login }, body });
  const senior = (verdict, who, sha = HEAD) => by('acme', `Senior review: ${verdict} (${who}, commit ${sha})\n\nFindings: none.`);
  const opusBody = BODY.replace('Risk: no', 'Risk: yes (row 2)');
  const geminiBody = opusBody.replace('Built by: Claude Code, Sonnet', 'Built by: Antigravity, Gemini 3 Pro');
  const riskyPr = (over = {}) => good({ body: opusBody, headRefOid: HEAD, additions: 27, deletions: 1, files: [{ path: 'lib/auth-actions.ts' }], ...over });

  test('the six rows go by what a change touches, on real past PRs, and size plays no part', () => {
    assert.equal(riskOf({ additions: 9, deletions: 2 }, ['pr-policy.mjs', 'test/cos-tools.test.mjs']), 'row 6 the checks themselves: pr-policy.mjs, test/cos-tools.test.mjs', 'an 11-line gate change is row 6 and no other row');
    assert.match(riskOf({ additions: 74 }, ['src/shared/StoreIds.lua']), /row 1 money/, 'product ids for sale');
    assert.match(riskOf({ additions: 4, deletions: 24 }, ['.github/workflows/ci.yml']), /row 6/, 'a cut to CI');
    assert.equal(riskOf({ additions: 278 }, ['tests/ShopSpec.lua', 'tests/RoundSpec.lua']), null, '278 lines of tests are not risky');
    assert.equal(riskOf({ additions: 626 }, ['docs/guide.md', 'docs/shots/login-375.png', 'README.md']), null, 'docs and a screenshot named login are not risky');
    assert.deepEqual(riskRows(['lib/billing.ts', 'lib/auth.ts', 'app/page.tsx']).map((r) => r.row), [1, 2]);
    for (const f of ['walls.mjs', 'test/walls.test.mjs', 'gate/leak-scan.mjs', 'install.sh', '.claude/settings.json', '.husky/pre-commit', 'gate/hooks/pre-commit', 'gate/key-scan.mjs', '.key-scan-allow', 'AGENTS.md', 'GEMINI.md', 'global/CLAUDE.md', 'RULES.md', 'skills/red-team/SKILL.md', 'skills/senior-review/SKILL.md', 'skills/cos/reference.md', 'agents/pass-reviewer.md', 'scheduled/pr-steward.md', 'rule-dupes.mjs', 'test/rule-dupes.test.mjs', 'startup-size.mjs', 'test/startup-size.test.mjs', 'test/startup-cap.test.mjs', 'gate/changed-tests.mjs', 'test/changed-tests.test.mjs']) assert.match(riskOf({}, [f]) ?? '', /row 6/, f);
    for (const f of ['wiki/topics/release-policy.md', 'reports/2026-12-16.md', 'skills/wiki/SKILL.md', 'mc/server.mjs', 'docs/auth-notes.md']) assert.equal(riskOf({}, [f]), null, f);
    assert.match(riskOf({}, ['docs/secrets.md']), /row 4/, 'a doc named for secrets is still checked');
    for (const f of ['tests/auth.spec.ts', 'tests/PurchaseSpec.lua', 'src/billing.test.ts', 'e2e/login.ts', '__tests__/delete-account.js']) assert.equal(riskOf({}, [f]), null, `${f}: a test of risky code is not risky`);
    assert.match(riskOf({}, ['tests/fixtures/.env.test']), /row 4/, 'a secret file among the tests still counts');
    assert.match(riskOf({}, ['test/auto-merge.test.mjs']), /row 6/, 'the gate\'s own tests stay in row 6');
  });

  test('agent instruction files are never "docs only", so they never auto-merge as docs', () => {
    for (const f of ['skills/wiki/SKILL.md', 'skills/vendor/a/b/SKILL.md', 'agents/helper.md', 'prompts/daily.md', 'global/pstack-models.md', '.cursorrules', 'rules/style.mdc', 'CLAUDE.md', 'app/CLAUDE.md']) {
      const t = tierOf({ additions: 3 }, ['docs/a.md', f]);
      assert.equal(t.tier, 'needs you', f);
      assert.match(t.why, /agent instruction or gate file|sensitive path/, f);
    }
    assert.equal(tierOf({ additions: 900 }, ['README.md', 'docs/a.md', 'wiki/topics/x.md']).tier, 'routine', 'plain docs stay routine');
  });

  test('the "Risk:" line: yes needs a row, a yes can raise the risk, a no cannot lower what the paths show', () => {
    assert.deepEqual(riskMark('Risk: yes (rows 1 and 4)').rows, [1, 4]);
    assert.deepEqual(riskMark('- **Risk:** yes, row 3, row 6').rows, [3, 6]);
    assert.equal(riskMark('Risk: No (docs only)').risky, false);
    assert.equal(riskMark('Risk: no\nRisk: yes (row 5)').risky, true, 'any yes wins');
    for (const bad of ['Risk: yes', 'Risk: yes (row 7)', 'Risk: low', 'Risk:']) assert.ok('invalid' in riskMark(bad), bad);
    assert.equal(riskMark('No risk line here'), null);

    assert.ok(failing(evaluatePr(good({ body: BODY.replace('Risk: no\n', '') })), 'risk'), 'a missing line fails');
    assert.ok(failing(evaluatePr(good({ body: BODY.replace('Risk: no', 'Risk: low') })), 'risk'), 'a line that is neither fails');
    assert.equal(line(evaluatePr(good()), 'risk').note, 'not risky');
    assert.equal(line(evaluatePr(good()), 'senior-review').status, 'n/a');

    const lowered = evaluatePr(good({ additions: 27, files: [{ path: 'lib/auth-actions.ts' }] }));
    assert.equal(line(lowered, 'risk').status, 'FLAG', 'the body says no, the paths say row 2');
    assert.match(line(lowered, 'risk').note, /The paths win/);
    assert.ok(failing(lowered, 'senior-review'), 'and the senior review is still needed');

    const raised = evaluatePr(good({ body: BODY.replace('Risk: no', 'Risk: yes (row 5)'), baseRefName: 'main' }));
    assert.match(line(raised, 'risk').note, /risky: the body marks row 5 public on merge/);
    assert.ok(failing(raised, 'senior-review'), 'a declared row needs the senior review even on safe paths');
    assert.ok(failing(raised, 'review-model') || line(raised, 'review-model').status === 'pass', 'and a strong reviewer');
  });

  const looksBy = (who) => `${BODY.replace('Risk: no', 'Risk: no (looks or wording only)').split('\n').filter((l) => !/independent review/i.test(l)).join('\n')}\n- [x] Independent review: ${who}\n`;
  const looks = looksBy('fresh session, Opus');
  const site = ['app/site.css', 'app/start/page.tsx', 'components/marketing/BarePage.tsx', 'components/marketing/Sections.tsx', 'components/Hero.tsx', 'content/home-copy.json', 'locales/fr.json', 'public/shot.png', 'public/logo.svg', 'fonts/body.woff2', 'docs/changes/start.md', 'e2e/public.spec.ts'].map((path) => ({ path }));

  test('"Risk: no (looks or wording only)" passes a site style and copy change with an Opus review and no senior review', () => {
    const r = evaluatePr(good({ body: looks, files: site }), TRUSTED);
    assert.equal(line(r, 'risk').status, 'pass');
    assert.match(line(r, 'risk').note, /^not risky.*the Opus reviewer reads .*app\/start\/page\.tsx/);
    assert.equal(line(r, 'senior-review').status, 'n/a');
    assert.equal(line(r, 'review-model').status, 'pass');
    assert.equal(r.ok, true, JSON.stringify(r.lines));
  });

  test('"looks or wording only" needs an Opus reviewer whatever the size, and the steward asks for one', () => {
    for (const who of ['fresh session, Sonnet', 'Antigravity, Gemini Pro', 'fresh session, Sonnet (Opus was out of usage)', 'Antigravity, Gemini Pro, not Opus', 'Claude, not Claude Opus', 'Gemini Pro instead of Opus', 'Claude, but not Opus']) {
      const r = evaluatePr(good({ body: looksBy(who), files: [{ path: 'app/site.css' }], additions: 1, deletions: 1 }), TRUSTED);
      assert.ok(failing(r, 'review-model'), who);
      assert.match(line(r, 'review-model').note, /Opus reviewer/);
    }
    for (const label of ['no (looks or wording only)', 'no, wording only', 'No (looks only)', 'no (only looks or wording)']) assert.match(strongReviewWhy({ body: `Risk: ${label}`, additions: 1 }, ['app/site.css']) ?? '', /looks or wording only/, label);
    assert.equal(strongReviewWhy({ body: BODY, additions: 1 }, ['app/site.css']), null, 'a PR without the label keeps the size rule');
  });

  test('an Opus review that only names the builder session after "not" still counts', () => {
    const files = [{ path: 'app/site.css' }];
    for (const who of ['fresh session, Opus 5.6 (not the Opus session that built it)', 'fresh session, Opus, not the Claude Opus builder']) assert.equal(line(evaluatePr(good({ body: looksBy(who), files, additions: 1, deletions: 1 }), TRUSTED), 'review-model').status, 'pass', who);
  });

  test('only a whole "looks or wording" reason is the label', () => {
    const looksOf = (risk) => riskMark(`Risk: ${risk}`).looks;
    for (const l of ['no (looks or wording only)', 'no (_looks or wording only_)', 'no (looks or wording) only', 'no, only the wording', 'no (looks/wording only)', 'no (looks & wording only)', 'no (looks or wording only, existing page)', 'no (looks or wording only — hero copy)', 'no (wording only: hero)', 'no (looks or wording, hero copy)', 'no (looks and/or wording only)', 'no (just looks or wording)', 'No risk (looks or wording only)', 'no looks or wording only', 'no: (looks or wording only)', 'no (wording-only)', 'no ("looks or wording only")', 'no (`looks or wording only`)', 'no [looks or wording only]', 'no (looks or wording changes only)', 'no (looks or wording only in the hero)', 'no (looks, wording only)', 'no looks or wording']) assert.equal(looksOf(l), true, l);
    for (const l of ['no', 'no (signed-in screen, wording only)', 'no, it looks like an internal script only', 'no (tests only)', 'no, looks fine', 'no (wordings file)', 'no, only looks up a cached value', 'no wording or looks change', 'no, only looks at the log file', 'no (only wording-parser tests)', 'no looks, wording or behaviour change', 'no (only)', 'no (looks, layout or wording only)', 'no (looks, layout and wording of a signed-in screen)', 'no (looks and wording of a signed-in screen)', 'no (wording, layout)', 'no (wording, prices and tax are untouched)', 'no looks or wording changes']) assert.equal(looksOf(l), false, l);
  });

  test('"looks or wording only" does not cover a money, sign-in, data, settings or check file in the diff', () => {
    for (const path of ['lib/billing.ts', 'lib/auth.ts', 'db/migrations/1.sql', 'vercel.json', 'walls.mjs']) {
      const r = evaluatePr(good({ body: looks, files: [...site, { path }] }), TRUSTED);
      assert.equal(line(r, 'risk').status, 'FLAG', path);
      assert.ok(failing(r, 'senior-review'), path);
    }
  });

  test('"looks or wording only" does not cover a file that can hold behaviour; without the label the same PR is judged as before', () => {
    const behaviour = [
      'components/ContactForm.tsx', 'app/api/lead/route.ts', 'components/Analytics.tsx', 'lib/gtm.ts', 'public/_redirects', 'public/_headers', 'package.json', 'lib/db.ts', 'lib/tenant.ts', 'content/plans.json', 'supabase/functions/lead/index.ts',
      'app/start/actions.ts', 'app/layout.tsx', 'components/ContactForm/index.tsx', 'components/ThemeContext.tsx', 'components/PlanCard.tsx', 'app/plans/page.tsx', 'content/plans.md', 'content/plans-copy.json', 'content/post.mdx', 'tailwind.config.ts', 'public/robots.txt', 'public/site.webmanifest', 'public/brochure.pdf', 'prompts/reply.md', 'CNAME',
      'content/pricing.md', 'docs/costs.md', 'content/subscriptions.md', 'refund.md', 'checkout.md', 'pricelist.md',
      'components/LeadFormSection.tsx', 'components/ContactFormCard.tsx', 'app/contact-form/page.tsx', 'components/AnalyticsHeader.tsx', 'components/TrackingImage.tsx', 'app/redirect/page.tsx', 'app/api/hero.tsx', 'components/ConsentBanner.tsx',
    ];
    for (const path of behaviour) {
      const files = [...site, { path }];
      const labelled = evaluatePr(good({ body: looks, files }), TRUSTED);
      assert.equal(line(labelled, 'risk').status, 'FLAG', path);
      assert.ok(line(labelled, 'risk').note.includes(path), path);
      assert.ok(failing(labelled, 'senior-review'), path);
      assert.equal(line(evaluatePr(good({ files }), TRUSTED), 'senior-review').status, 'n/a', `${path} without the label`);
    }
  });

  test('the "Built by:" line names the family; a risky PR fails without it, a safe one is only flagged', () => {
    assert.deepEqual(builtBy('Built by: Claude Code, Sonnet').families, ['claude']);
    assert.deepEqual(builtBy('- **Built by:** Antigravity, Gemini 3 Pro').families, ['gemini']);
    assert.deepEqual(builtBy('Built by: Antigravity (Gemini Pro), fixes by Claude Code (Opus)').families, ['claude', 'gemini']);
    assert.equal(builtBy('nothing'), null);
    const none = BODY.replace('Built by: Claude Code, Sonnet\n', '');
    const safe = evaluatePr(good({ body: none }));
    assert.equal(line(safe, 'built-by').status, 'FLAG');
    assert.equal(safe.ok, true);
    assert.ok(failing(evaluatePr(riskyPr({ body: none.replace('Risk: no', 'Risk: yes (row 2)') })), 'built-by'));
    assert.ok(failing(evaluatePr(good({ body: BODY.replace('Claude Code, Sonnet', 'a worker'), additions: 27, files: [{ path: 'lib/auth-actions.ts' }] })), 'built-by'), 'no family named');
  });

  test('a risky PR needs a senior pass on the head commit by a strong model of the other family', () => {
    const none = evaluatePr(riskyPr(), TRUSTED);
    assert.ok(failing(none, 'senior-review'));
    assert.match(line(none, 'senior-review').note, /Antigravity on Gemini Pro runs skills\/senior-review\/SKILL\.md on commit c{40} and posts/);
    assert.equal(none.ok, false);

    const pass = evaluatePr(riskyPr({ comments: [senior('pass', 'Antigravity, Gemini 3 Pro')] }), TRUSTED);
    assert.equal(line(pass, 'senior-review').status, 'pass', JSON.stringify(pass.lines));
    assert.equal(line(pass, 'review-model').status, 'pass', 'the senior pass is the strong review');
    assert.equal(pass.ok, true, JSON.stringify(pass.lines));
    assert.equal(pass.eligible, false, 'a risky PR never auto-merges');
    assert.match(line(pass, 'auto-merge').note, /risky: the hub merges after the owner's yes/);

    const cases = [
      ['a comment by someone else', [by('mallory', `Senior review: pass (Antigravity, Gemini 3 Pro, commit ${HEAD})`)], /no "Senior review:" comment yet/],
      ['a review of an older commit', [senior('pass', 'Antigravity, Gemini 3 Pro', 'd'.repeat(40))], /was of commit ddddddd and the head is now ccccccc/],
      ['a review that names no commit', [by('acme', 'Senior review: pass (Antigravity, Gemini 3 Pro)')], /cannot be read/],
      ['a fail', [senior('fail', 'Antigravity, Gemini 3 Pro')], /failed: the builder fixes each finding/],
      ['the same family', [senior('pass', 'fresh session, Opus')], /is by claude, and claude built it: it has to come from Antigravity on Gemini Pro/],
      ['a weak model', [senior('pass', 'Antigravity, Gemini Flash')], /names no strong model/],
      ['"Gemini Pro was out"', [senior('pass', 'Sonnet, Gemini Pro was out of usage')], /names no strong model|is by/],
      ['the verdict not on the first line', [by('acme', `Notes first.\nSenior review: pass (Antigravity, Gemini 3 Pro, commit ${HEAD})`)], /no "Senior review:" comment yet/],
    ];
    for (const [name, comments, re] of cases) {
      const r = evaluatePr(riskyPr({ comments }), TRUSTED);
      assert.ok(failing(r, 'senior-review'), name);
      assert.match(line(r, 'senior-review').note, re, name);
    }
    assert.equal(riskOf({}, ['src/merge-sort.ts', 'components/MergeConflictView.tsx', 'lib/mergeCart.ts']), null, 'a file with "merge" in its name is not the checks');
    for (const f of ['make-starter.mjs', 'make-codex-starter.mjs', 'starter-update.mjs', 'test/make-starter.test.mjs']) assert.match(riskOf({}, [f]) ?? '', /row 6/, `${f} is a gate file`);
    const quoted = evaluatePr(riskyPr({ comments: [by('acme', `> Senior review: pass (Antigravity, Gemini 3 Pro, commit ${HEAD})\n\nI agree.`), senior('pass', 'Antigravity, Gemini 3 Pro')] }), TRUSTED);
    assert.equal(line(quoted, 'senior-review').status, 'pass', 'a quoted verdict is ignored, not unreadable');
    assert.equal(line(evaluatePr(riskyPr({ comments: [by('acme', `> Senior review: pass (Antigravity, Gemini 3 Pro, commit ${HEAD})`)] }), TRUSTED), 'senior-review').status, 'FAIL', 'a quote alone is no verdict');
    const short = evaluatePr(riskyPr({ comments: [senior('pass', 'Antigravity, Gemini 3 Pro', HEAD.slice(0, 7))] }), TRUSTED);
    assert.ok(failing(short, 'senior-review'), 'a 7-character commit is not a verdict on the head');
    assert.match(line(short, 'senior-review').note, /full 40-character sha/);
    const sibling = evaluatePr(riskyPr({ comments: [senior('pass', 'Antigravity, Gemini 3 Pro', HEAD.slice(0, 7) + 'd'.repeat(33))] }), TRUSTED);
    assert.ok(failing(sibling, 'senior-review'), 'a different commit with the same first 7 characters is not the head');
    assert.match(riskOf({}, ['app/api/e2e/login/route.ts']) ?? '', /row 2/, 'a route in a folder named e2e is a route, not a test');
    const MAIN_RISKY = ['app/api/e2e/login/route.ts', 'lib/mergeAccounts.ts', 'lib/auth.test.ts', 'src/login.spec.ts', 'lib/auth.ts', 'db/migrations/1.sql', 'lib/billing.ts', 'mc/merge.mjs', 'lib/delete-user.ts'];
    for (const f of [...MAIN_RISKY, 'src/x.ts']) assert.equal(!!strongReviewWhy({ additions: 5 }, [f]), RISKY_PATH.test(f), `${f}: a path that main sends to a strong reviewer still needs one`);
    for (const c of ['Senior review (round 2): fail (Antigravity, Gemini 3 Pro)', 'Senior review - fail (Antigravity, Gemini 3 Pro)', 'senior review round 2: FAIL', 'Senior-review: fail', 'Senior review: rejected', 'Senior review: needs changes', 'Senior reviewer verdict: fail']) {
      assert.ok(failing(evaluatePr(riskyPr({ comments: [senior('pass', 'Antigravity, Gemini 3 Pro'), by('acme', c)] }), TRUSTED), 'senior-review'), `${c}: a near-miss verdict is unreadable, so an older pass does not stand`);
    }
    for (const c of ['[Senior review] fail', '\u200BSenior review: fail', 'Senior\u200B review: fail', '1. Senior review: fail', '\u274C Senior review: fail', '## Senior review', 'Senior reviews: fail', 'Senior code review: fail', 'Senior review fails', '**Senior review** fails', 'Senior reviewed: fail', 'Senior reviewing: fail', 'Senior\u2013review: fail', 'Senior\u2011review: fail', 'Senior.review: fail', 'Senior&nbsp;review: fail', 'Senior&#8203;review: fail', 'Sen&shy;ior review: fail', 'Senior\u034Freview: fail', 'Senior\u3164review: fail', 'Senior\u2800review: fail', 'Senior review \u274C', 'Senior review \u{1F44E}', 'Senior review by Opus: do not merge', 'Senior review by Opus: no-go', '\uFF33\uFF45\uFF4E\uFF49\uFF4F\uFF52 review: fail', '<!-- -->\nSenior review: fail', '&nbsp;\nSenior review: fail', 'Senior review<!--\n-->: fail', '[//]: # (note)\nSenior review: fail', 'Senior review: requested changes', 'Senior review: wanted fixes, fail', 'Senior review: pass (Fresh, Gemini 3 Pro <!--, commit '+'a'.repeat(40)+')\n-->, commit '+'b'.repeat(40)+')','Senior&MediumSpace;review: fail', '[a]:http://x\nSenior review: fail', '[](http://x)\nSenior review: fail', '<div hidden>x</div>\nSenior review: fail','__Senior review__: fail', '_Senior review_: fail', 'Senior review_: fail', '- [x] Senior review: fail', '<!-- x --> Senior review: fail', 'Senior\u00ADreview: fail', '\u200B\nSenior review: fail', '<b>Senior review</b>: fail', '| Senior review | fail |', 'Senior review\uFF1A\u274C']) {
      assert.ok(failing(evaluatePr(riskyPr({ comments: [senior('pass', 'Antigravity, Gemini 3 Pro'), by('acme', c)] }), TRUSTED), 'senior-review'), `${JSON.stringify(c)}: unreadable, so an older pass does not stand`);
    }
    assert.equal(line(evaluatePr(riskyPr({ comments: [senior('pass', 'Antigravity, Gemini 3 Pro'), by('acme', 'Senior review requested from Antigravity for the next commit.')] }), TRUSTED), 'senior-review').status, 'pass', 'chatter is not a verdict');
    const later = evaluatePr(riskyPr({ comments: [senior('fail', 'Antigravity, Gemini 3 Pro', 'd'.repeat(40)), senior('pass', 'Antigravity, Gemini 3 Pro')] }), TRUSTED);
    assert.equal(line(later, 'senior-review').status, 'pass', 'one fail, then a pass on the fixed commit');
  });

  test('a failed senior review never ends the loop: the newest commit passes when the other family passes it', () => {
    const gemini = 'Antigravity, Gemini 3 Pro';
    const olderFails = (n) => Array.from({ length: n }, (_, i) => senior('fail', gemini, String(i + 1).repeat(40)));
    const check = (comments, opts = TRUSTED) => line(evaluatePr(riskyPr({ comments }), opts), 'senior-review');
    for (const n of [2, 3, 7]) {
      const passed = evaluatePr(riskyPr({ comments: [...olderFails(n), senior('pass', gemini)] }), TRUSTED);
      assert.equal(line(passed, 'senior-review').status, 'pass', `${n} earlier fails, then a pass on the head`);
      assert.equal(passed.ok, true);
      assert.equal(passed.eligible, false, 'a risky PR never auto-merges');
    }

    const strict = [
      ['a fail on the head, then a pass on the head', [...olderFails(2), senior('fail', gemini), senior('pass', gemini)], /the senior review of ccccccc failed/],
      ['a pass on the head, then a fail on the head', [...olderFails(2), senior('pass', gemini), senior('fail', gemini)], /the senior review of ccccccc failed/],
      ['a pass on the head by another family, after a fail on the head', [senior('fail', gemini), senior('pass', 'Codex, gpt-6.3-astra')], /the senior review of ccccccc failed/],
      ['a pass on an older commit', [...olderFails(2), senior('pass', gemini, 'd'.repeat(40))], /was of commit ddddddd and the head is now ccccccc/],
      ['no review of the head yet', olderFails(2), /was of commit 2222222 and the head is now ccccccc/],
      ['an unreadable verdict', [...olderFails(2), senior('pass', gemini), by('acme', 'Senior review: pass-with-findings')], /cannot be read/],
      ['a pass by the builder\'s family', [...olderFails(2), senior('pass', 'fresh session, Opus')], /is by claude, and claude built it/],
      ['a pass by a weak model', [...olderFails(2), senior('pass', 'Antigravity, Gemini Flash')], /names no strong model/],
      ['a pass by another login', [...olderFails(2), by('mallory', `Senior review: pass (${gemini}, commit ${HEAD})`)], /the head is now ccccccc/],
    ];
    for (const [name, comments, re] of strict) {
      const got = check(comments);
      assert.equal(got.status, 'FAIL', name);
      assert.match(got.note, re, name);
    }

    for (const comments of [olderFails(2), [...olderFails(2), senior('fail', gemini)], [...olderFails(4), senior('pass', gemini)], [...olderFails(2), senior('pass', 'fresh session, Opus')]]) {
      for (const opts of [TRUSTED, { ...TRUSTED, ownerReview: true }]) assert.doesNotMatch(check(comments, opts).note, /goes to the owner|on GitHub|owner merges/i, 'no message sends the merge to the owner');
    }
  });

  test('a fail on the head commit beats a pass on it, in either order: only a new commit clears a fail', () => {
    const P = senior('pass', 'Antigravity, Gemini 3 Pro');
    const F = senior('fail', 'Antigravity, Gemini 3 Pro');
    for (const comments of [[F, P], [P, F]]) {
      const r = evaluatePr(riskyPr({ comments }), TRUSTED);
      assert.ok(failing(r, 'senior-review'), JSON.stringify(comments.map((c) => c.body.slice(15, 19))));
      assert.match(line(r, 'senior-review').note, /the senior review of ccccccc failed/);
    }
    // With the owner's call too: a fail by the other family is not something the override covers.
    const over = opusBody.replace('Risk: yes (row 2)', 'Risk: yes (row 2)\nOwner override: "ship now with a fresh Opus review" (2026-12-16). Gemini review owed.');
    const overridden = evaluatePr(riskyPr({ body: over, comments: [F, senior('pass', 'fresh session, Opus')] }), { ...TRUSTED, ownerReview: true, owedLogged: true });
    assert.ok(failing(overridden, 'senior-review'), 'a Gemini fail on the head, then an Opus pass, with the override');
  });

  test('a verdict line nobody can place fails the check, and never leaves an older pass standing', () => {
    const P = senior('pass', 'Antigravity, Gemini 3 Pro');
    const h = HEAD;
    const odd = [
      `Senior review: failed (Antigravity, Gemini 3 Pro, commit ${h})`,
      '**Senior review: fail**',
      'Senior review: fail (Antigravity, Gemini 3 Pro)',
      'Senior review: fail (Antigravity, Gemini 3 Pro, commit abc123)',
      `Senior review: fail (Antigravity, Gemini 3 Pro, commit: ${h})`,
      `Senior review: fail (Antigravity, Gemini 3 Pro, commit \`${h}\`)`,
      `Senior review: pass-with-findings, 3 blockers (Antigravity, Gemini 3 Pro, commit ${h})`,
      `Senior review: pass, see below (Antigravity, Gemini 3 Pro, commit ${h})`,
    ];
    for (const first of odd) {
      for (const comments of [[P, by('acme', first)], [by('acme', first)]]) {
        const r = evaluatePr(riskyPr({ comments }), TRUSTED);
        assert.ok(failing(r, 'senior-review'), first);
        assert.match(line(r, 'senior-review').note, /cannot be read/, first);
      }
    }
    const talk = evaluatePr(riskyPr({ comments: [P, by('acme', 'Senior review requested from Antigravity for the next commit.')] }), TRUSTED);
    assert.equal(line(talk, 'senior-review').status, 'pass', 'a comment that only talks about the review is not a verdict');
    const swapped = evaluatePr(riskyPr({ comments: [by('acme', `Senior review: pass (Antigravity, Gemini Flash, instead of Gemini Pro, commit ${h})`)] }), TRUSTED);
    assert.match(line(swapped, 'senior-review').note, /names no strong model/, 'a line that names the weaker model is not a strong review');
  });

  test('the risk check fails when the file list is missing or cut, and lines hidden in a comment or code fence do not count', () => {
    const many = Array.from({ length: 100 }, (_, i) => ({ path: `src/part${i}.ts` }));
    const cut = evaluatePr(good({ changedFiles: 150, files: many }), TRUSTED);
    assert.ok(failing(cut, 'risk'));
    assert.match(line(cut, 'risk').note, /cannot be checked: only 100 of 150 changed files are listed/);
    assert.match(line(evaluatePr(good({ files: [] }), TRUSTED), 'risk').note, /cannot be checked: no changed files are listed/);
    assert.match(line(evaluatePr(good({ files: many }), TRUSTED), 'risk').note, /may be cut at 100/);
    assert.equal(line(evaluatePr(good({ changedFiles: 100, files: many }), TRUSTED), 'risk').status, 'pass', 'a full list of 100 is fine');
    assert.equal(line(evaluatePr(good({ changedFiles: 150, files: many, body: opusBody }), TRUSTED), 'risk').status, 'pass', 'marked risky: handled as risky, cut list or not');

    const hidden = BODY.replace('Risk: no', '<!--\nRisk: no\n-->\n```\nRisk: no\n```').replace('Built by: Claude Code, Sonnet', '<!-- Built by: Antigravity, Gemini 3 Pro -->');
    assert.equal(riskMark(hidden), null);
    assert.equal(builtBy(hidden), null);
    assert.match(line(evaluatePr(good({ body: hidden }), TRUSTED), 'risk').note, /no "Risk:" line/);
    assert.deepEqual(riskMark('Built by: Claude Code, Sonnet\r\nRisk: yes (row 2)\r\n').rows, [2], 'CRLF line ends');

    const row5 = evaluatePr(good({ body: BODY.replace('Risk: no', 'Risk: yes (row 5)') }), TRUSTED);
    assert.match(line(row5, 'tier').note, /^needs you \(risky: the body marks row 5 public on merge\)/, 'a PR marked risky is never routine');
  });

  test('the path rules: a test is told by its file name, and gate, registry and agent rule files are never plain files', () => {
    for (const f of ['app/api/test/login/route.ts', 'src/specs/payment.ts', 'supabase/tests/delete_all_users.sql', 'src/shared/GamePassSpec.luau', 'lib/user_roles.ts', 'lib/mfa_setup.ts', 'db/rls_helpers.ts', 'scripts/migrate.ts', 'app/admin/users/route.ts'])
      assert.notEqual(riskOf({}, [f]), null, f);
    for (const f of ['src/auth.test.ts', 'e2e/login.spec.ts', 'e2e/login.ts', '__tests__/delete-account.js', 'tests/test_billing.py', 'src/shared/GamePass.spec.luau']) assert.equal(riskOf({}, [f]), null, f);
    for (const f of ['ready.mjs', 'coord.mjs', 'claim.mjs', 'projects.json', 'gate/queue.mjs', 'test/ready.test.mjs', 'codex-starter/gate/codex-gate.mjs', 'codex-starter/agents/harness-reviewer.toml', 'AGENTS.override.md'])
      assert.match(riskOf({}, [f]) ?? '', /^row 6 the checks themselves/, f);
    for (const f of ['.agent/rules/style.md', '.agent/workflows/ship.md', 'AGENTS.override.md', '.gemini/notes.md'])
      assert.equal(tierOf({ additions: 3, deletions: 0, changedFiles: 1 }, [f]).tier, 'needs you', f);
    assert.equal(tierOf({ additions: 3, deletions: 0, changedFiles: 1 }, ['wiki/topics/notes.md']).tier, 'routine');
  });

  for (const [credit, family] of [['Claude Code, Sonnet', 'claude'], ['Codex, gpt-6', 'gpt'],
    ['Antigravity, Gemini 3.1 Pro (High)', 'gemini']]) {
    test('only the Built by line credits ' + credit, () => {
      const builder = 'Built by: ' + credit;
      for (const note of [
        '- [x] Independent review: <reviewer>, <model>, <what it found>',
        '- [x] Independent review: pstack review subagent, Opus, no findings',
        '- [x] Independent review: Claude Code, Opus, no findings',
        'Independent review: Claude Code, Opus, 2 low fixed',
        'Independent review: general-purpose subagent, Opus',
        'Independent review: Opus, ' + HEAD + ' (PASS)',
        'Senior review: owed (Opus out of usage)',
        'Independent review: Opus subagent, code PASS, scope PASS',
        'Security audit: node ~/Projects/claude-harness/gate/security-audit.mjs, no findings',
        'Security audit: no findings (claude-harness gate)',
        'Independent review: Opus, pass. See CLAUDE.md rule 3.',
        'Review: Codex, gpt-6, wrote tests with Gemini and Claude',
        'Also built by: Gemini', 'Co-Authored-By: Codex', 'and Claude Code',
      ]) {
        for (const body of [builder + '\n' + note, note + '\n\n' + builder]) {
          assert.deepEqual(builtBy(body), { text: credit, families: [family] }, note);
        }
      }
    });
  }

  test('review prose and hidden credits leave the Built by line missing', () => {
    const body = BODY.replace('Built by: Claude Code, Sonnet', [
      'Senior review: pass (Opus). Built with Codex.',
      '<!-- Built by: Antigravity -->', '~~~', 'Built by: Codex', '~~~',
    ].join('\n'));
    assert.equal(builtBy(body), null);
    assert.equal(line(evaluatePr(good({ body })), 'built-by').status, 'FLAG');
    const risky = evaluatePr(riskyPr({ body, comments: [senior('pass', 'Claude Code, Opus')] }), TRUSTED);
    assert.ok(failing(risky, 'built-by'));
    assert.ok(failing(risky, 'senior-review'));
  });

  test('the senior reviewer must be outside every visible Built by family', () => {
    const body = opusBody + '\nBuilt by: Codex\nBuilt by: Codex\nIndependent review: Antigravity, Gemini Pro';
    assert.deepEqual(builtBy(body).families, ['claude', 'gpt']);
    const check = reviewer => line(evaluatePr(riskyPr({ body, comments: [senior('pass', reviewer)] }), TRUSTED), 'senior-review').status;
    assert.equal(check('Claude Code, Opus'), 'FAIL');
    assert.equal(check('Codex, gpt-6'), 'FAIL');
    assert.equal(check('Antigravity, Gemini Pro'), 'pass');
  });

  test('senior reviews identify o-series and Astra as GPT family names', () => {
    for (const name of ['o5', 'Astra 6.3']) {
      const [review] = seniorReviewsOf([senior('pass', name + ', instead of Opus')], TRUSTED.trusted);
      assert.ok(review.families.includes('gpt'));
    }
  });

  for (const model of ['GPT6', 'ChatGPT', 'GPT6.3-astra']) {
    test('a second builder named ' + model + ' cannot self-review', () => {
      const body = opusBody.replace('Claude Code, Sonnet', 'Claude Code and ' + model);
      const result = evaluatePr(riskyPr({ body, comments: [senior('pass', 'Codex, gpt-6.3-astra')] }), TRUSTED);
      assert.ok(failing(result, 'senior-review'));
      assert.deepEqual(builtBy(body).families, ['claude', 'gpt']);
    });
  }

  for (const reviewer of ['o5, instead of Opus', 'Astra 6.3, instead of Opus', 'Соdех, Opus', 'COS, Opus',
    'Claude Code, Unknown Opus', 'Claude Code and Astra, Opus', 'Antigravity, Gemini Pro and o5']) {
    test('a Codex build rejects the senior reviewer ' + reviewer, () => {
      const body = opusBody.replace('Claude Code, Sonnet', 'Codex');
      const result = evaluatePr(riskyPr({ body, comments: [senior('pass', reviewer)] }), TRUSTED);
      assert.ok(failing(result, 'senior-review'));
    });
  }

  test('senior reviews identify the family behind Cyrillic letters in Codex', () => {
    const [review] = seniorReviewsOf([senior('pass', 'Соdех, Opus')], TRUSTED.trusted);
    assert.ok(review.families.includes('gpt'));
  });

  test('Codex builds need another family and only an identified senior model counts', () => {
    const body = opusBody.replace('Built by: Claude Code, Sonnet', 'Built by: Codex');
    const check = (body, reviewer) => evaluatePr(riskyPr({ body, comments: [senior('pass', reviewer, HEAD)] }), TRUSTED);
    const other = check(body, 'Claude Code, Opus');
    assert.equal(line(other, 'built-by').status, 'pass');
    assert.equal(line(other, 'senior-review').status, 'pass');
    assert.ok(failing(check(body, 'Codex, GPT-6'), 'senior-review'));
    assert.equal(line(check(opusBody, 'Codex, GPT-6'), 'senior-review').status, 'pass');
    assert.equal(line(check(geminiBody, 'Codex, gpt-6.3-astra'), 'senior-review').status, 'pass');
    assert.ok(failing(check(body, 'Codex, gpt-6.3-astra'), 'senior-review'));
    const short = senior('pass', 'Codex, gpt-6.3-astra', HEAD.slice(0, 12));
    assert.ok(failing(evaluatePr(riskyPr({ comments: [short] }), TRUSTED), 'senior-review'));
    for (const name of ['Codex', 'Codex, Opus', 'Codex, gpt-6.3-astra-mini', 'Codex, GPT-6 mini', 'Codex, GPT-6 unavailable'])
      assert.ok(failing(check(opusBody, name), 'senior-review'));
  });

  test('an Antigravity build is reviewed by Opus, never by its own Gemini Pro (a past PR passed on its own family\'s review)', () => {
    const own = evaluatePr(riskyPr({ body: geminiBody, comments: [senior('pass', 'Final Pro Code Reviewer, Gemini 3 Pro')] }), TRUSTED);
    assert.ok(failing(own, 'senior-review'));
    assert.match(line(own, 'senior-review').note, /gemini built it: it has to come from a fresh Opus session/);
    const other = evaluatePr(riskyPr({ body: geminiBody, comments: [senior('pass', 'fresh session, Opus')] }), TRUSTED);
    assert.equal(line(other, 'senior-review').status, 'pass');
    const both = geminiBody.replace('Built by: Antigravity, Gemini 3 Pro', 'Built by: Antigravity, Gemini 3 Pro; fixes by Claude Code, Opus');
    const mixed = evaluatePr(riskyPr({ body: both, comments: [senior('pass', 'fresh session, Opus')] }), TRUSTED);
    assert.match(line(mixed, 'senior-review').note, /both built this.*the owner decides/);
  });

  test('the owner\'s call when the other family is out: the flag, the body line and a fresh strong review, all three', () => {
    const line2 = 'Owner override: "ship now with a fresh Opus review" (2026-12-16). Gemini review owed.';
    const withLine = opusBody.replace('Risk: yes (row 2)', `Risk: yes (row 2)\n${line2}`);
    const opusPass = [senior('pass', 'fresh session, Opus')];
    assert.deepEqual(ownerOverride(withLine).ok, true);
    assert.equal(ownerOverride('Owner override: he said ok').ok, false, 'no quote and no date');
    for (const bad of ['Owner override: no. The owner said "do not merge without Gemini" on 2026-12-16', 'Owner override: "ship now" 2026-12-16. Gemini review owed.', 'Owner override: "ship now" (2026-12-16).', 'Owner override: "ship now" (2026-12-16). Review done.'])
      assert.equal(ownerOverride(bad).ok, false, bad);
    assert.equal(ownerOverride('Owner override: "ship now" (2026-12-16). Opus review owed').ok, true);
    assert.equal(ownerOverride('nothing'), null);

    const ok = evaluatePr(riskyPr({ body: withLine, comments: opusPass }), { ...TRUSTED, ownerReview: true });
    assert.equal(line(ok, 'senior-review').status, 'FLAG', JSON.stringify(ok.lines));
    assert.match(line(ok, 'senior-review').note, /owner override.*That review is owed/);
    assert.equal(ok.ok, true);
    assert.equal(ok.eligible, false);

    const noFlag = evaluatePr(riskyPr({ body: withLine, comments: opusPass }), TRUSTED);
    assert.ok(failing(noFlag, 'senior-review'), 'the body line alone is not the owner\'s call');
    assert.match(line(noFlag, 'senior-review').note, /counts only on the one merge command that carries HARNESS_OWNER_REVIEW=1/);
    const noLine = evaluatePr(riskyPr({ comments: opusPass }), { ...TRUSTED, ownerReview: true });
    assert.ok(failing(noLine, 'senior-review'), 'the flag alone leaves no record');
    assert.match(line(noLine, 'senior-review').note, /also needs an "Owner override:" line/);
    const noWords = evaluatePr(riskyPr({ body: opusBody.replace('Risk: yes (row 2)', 'Risk: yes (row 2)\nOwner override: yes'), comments: opusPass }), { ...TRUSTED, ownerReview: true });
    assert.match(line(noWords, 'senior-review').note, /has to read: "<the owner's exact words>" \(YYYY-MM-DD\)\. <Gemini \| Opus> review owed\./);
    const twoFails = [senior('fail', 'Antigravity, Gemini 3 Pro', 'd'.repeat(40)), senior('fail', 'Antigravity, Gemini 3 Pro', 'e'.repeat(40)), ...opusPass];
    const closed = evaluatePr(riskyPr({ body: withLine, comments: twoFails }), { ...TRUSTED, ownerReview: true, owedLogged: true });
    assert.ok(failing(closed, 'senior-review'), 'two failed senior reviews: the override no longer applies');
    assert.match(line(closed, 'senior-review').note, /does not cover a PR with 2 failed senior reviews: commit ccccccc waits for the other family/);
    assert.doesNotMatch(line(closed, 'senior-review').note, /goes to the owner|on GitHub/);
    const otherFamilyAfterFails = evaluatePr(riskyPr({ body: withLine, comments: [...twoFails.slice(0, 2), senior('pass', 'Antigravity, Gemini 3 Pro')] }), { ...TRUSTED, ownerReview: true, owedLogged: true });
    assert.equal(line(otherFamilyAfterFails, 'senior-review').status, 'pass', 'the other family passed the head: no override is in play');
    const oneFail = evaluatePr(riskyPr({ body: withLine, comments: [twoFails[0], ...opusPass] }), { ...TRUSTED, ownerReview: true, owedLogged: true });
    assert.equal(line(oneFail, 'senior-review').status, 'FLAG', 'one earlier fail: the override still applies');
    const failOnHead = evaluatePr(riskyPr({ body: withLine, comments: [senior('fail', 'Antigravity, Gemini 3 Pro'), ...opusPass] }), { ...TRUSTED, ownerReview: true, owedLogged: true });
    assert.ok(failing(failOnHead, 'senior-review'), 'an override never covers a fail on the newest commit');
    assert.match(line(failOnHead, 'senior-review').note, /the senior review of ccccccc failed.*never covers a fail on the newest commit: only a new fix commit clears it/);
    const failOnHeadAfterTwo = evaluatePr(riskyPr({ body: withLine, comments: [...twoFails.slice(0, 2), senior('fail', 'Antigravity, Gemini 3 Pro'), ...opusPass] }), { ...TRUSTED, ownerReview: true, owedLogged: true });
    assert.match(line(failOnHeadAfterTwo, 'senior-review').note, /only a new fix commit clears it/);
    assert.doesNotMatch(line(failOnHeadAfterTwo, 'senior-review').note, /waits for the other family/);
    const noReview = evaluatePr(riskyPr({ body: withLine }), { ...TRUSTED, ownerReview: true });
    assert.ok(failing(noReview, 'senior-review'), 'an override is never a merge with no review');
    assert.match(line(noReview, 'senior-review').note, /still needs a fresh strong review/);
    const safe = evaluatePr(good(), { ...TRUSTED, ownerReview: true });
    assert.equal(line(safe, 'senior-review').status, 'n/a', 'the flag changes nothing on a PR that is not risky');

    const notLogged = evaluatePr(riskyPr({ body: withLine, comments: opusPass }), { ...TRUSTED, ownerReview: true, owedLogged: false });
    assert.ok(failing(notLogged, 'senior-review'), 'an override with no line in the request log would never be listed as owed');
    assert.match(line(notLogged, 'senior-review').note, /request log has no "owed" line for this PR/);
    assert.equal(line(evaluatePr(riskyPr({ body: withLine, comments: opusPass }), { ...TRUSTED, ownerReview: true, owedLogged: true }), 'senior-review').status, 'FLAG');
  });

  test('no rule text or pr-check source sends a failed review to the owner to merge', () => {
    const root = fileURLToPath(new URL('..', import.meta.url));
    for (const f of ['pr-policy.mjs', 'cos-tools.mjs', 'walls.mjs', 'RULES.md', 'skills/senior-review/SKILL.md', 'skills/cos/reference.md', 'skills/cos/SKILL.md']) {
      const text = readFileSync(join(root, f), 'utf8').replace(/\s+/g, ' ');
      assert.doesNotMatch(text, /merges?( it| the PR)? on GitHub|GitHub himself|PR goes to the owner|after two fails|no third round/i, f);
    }
  });

  test('the request log line that an owner override needs names this PR', () => {
    const log = ['# Owner requests', '- 2026-12-16 08:10 claude | acme/app#7 | building', '- 2026-12-16 09:30 owed | Gemini review of acme/app#7 at abc1234 | owner: "ship now" | got: Opus review', '- 2026-12-15 owed | Opus review of acme/other#70 at def5678 | owner: "go"', '- 2026-12-14 10:00 reviewed | Gemini review of acme/app#9 at 0123abc'].join('\n');
    assert.equal(owedLineFor(log, 'acme/app', 7), true);
    assert.equal(owedLineFor(log, 'Acme/App', '7'), true, 'case does not matter');
    assert.equal(owedLineFor(log, 'acme/other', 7), false, '#70 is not #7');
    assert.equal(owedLineFor(log, 'acme/other', 70), true, 'a line with no time counts');
    assert.equal(owedLineFor(log, 'acme/app', 9), false, 'a reviewed line is no longer owed');
    assert.equal(owedLineFor('- 2026-12-16 09:00 owed | Gemini review of megacme/app#7 at abc1234', 'acme/app', 7), false, 'another owner whose name ends the same way');
    assert.equal(owedLineFor('', 'acme/app', 7), false);
  });

  test('senior review comments are read as data: verdict, commit, family, strong model', () => {
    const r = seniorReviewsOf([by('Acme', '  Senior review: PASS (Antigravity, Gemini 3 Pro, commit ABCDEF1234ABCDEF1234ABCDEF1234ABCDEF1234)\nrest'), by('acme', 'Looks good'), by('x', 'Senior review: pass (Opus, commit abcdef1)')], ['acme']);
    assert.equal(r.length, 1);
    assert.deepEqual([r[0].verdict, r[0].commit, r[0].families, r[0].strong], ['pass', 'abcdef1234'.repeat(1) + 'abcdef1234abcdef1234abcdef1234', ['gemini'], true]);
  });

  test('pr-check takes --owner-review and prints the three new lines', () => {
    const out = [];
    const pr = riskyPr({ comments: [senior('pass', 'Antigravity, Gemini 3 Pro')], state: 'OPEN' });
    const code = runPrCheck(['acme/app#7'], { fetchPr: () => pr, out: (l) => out.push(l), err: (l) => out.push(l) });
    const text = out.join('\n');
    assert.match(text, /^risk: pass - risky: row 2 access: lib\/auth-actions\.ts; the body marks row 2 access$/m, text);
    assert.match(text, /^built-by: pass - claude$/m);
    assert.match(text, /^senior-review: pass - /m);
    assert.equal(code, 0, text);

    const dir = mkdtempSync(join(tmpdir(), 'owed-'));
    try {
      const requests = join(dir, 'owner-requests.md');
      writeFileSync(requests, '# Owner requests\n');
      const over = riskyPr({ body: opusBody.replace('Risk: yes (row 2)', 'Risk: yes (row 2)\nOwner override: "ship now with a fresh Opus review" (2026-12-16). Gemini review owed.'), comments: [senior('pass', 'fresh session, Opus')], state: 'OPEN' });
      const run = (...args) => {
        const lines = [];
        const exit = runPrCheck(['acme/app#7', '--requests', requests, ...args], { fetchPr: () => over, out: (l) => lines.push(l), err: (l) => lines.push(l) });
        return { exit, text: lines.join('\n') };
      };
      assert.match(run().text, /^senior-review: FAIL - .*counts only on the one merge command/m, 'without the flag the override does not count');
      const unlogged = run('--owner-review');
      assert.equal(unlogged.exit, 1, unlogged.text);
      assert.match(unlogged.text, /^senior-review: FAIL - .*request log has no "owed" line for this PR/m);
      writeFileSync(requests, '# Owner requests\n- 2026-12-16 09:30 owed | Gemini review of acme/app#7 at aaaaaaa | owner: "ship now with a fresh Opus review" | got: Opus review\n');
      const logged = run('--owner-review');
      assert.match(logged.text, /^senior-review: FLAG - .*owner override/m, logged.text);
      assert.equal(logged.exit, 0, logged.text);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
