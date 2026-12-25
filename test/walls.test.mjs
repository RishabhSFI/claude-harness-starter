import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = realpathSync(join(fileURLToPath(import.meta.url), '..', '..'));
const HOOK = join(ROOT, 'walls.mjs');
const { splitCommands, decide, main, realDeps } = await import(HOOK);
const { goLiveVerdict } = await import(join(ROOT, 'ready.mjs'));
const { loadRegistry } = await import(join(ROOT, 'cos.mjs'));
const { parseOps } = await import(join(ROOT, 'ops.mjs'));

let tmp;
let repo;
let fakeGh;
let fakeVercel;
const MINE = 'acme/widgets';

const sh = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
};

before(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'walls-')));
  repo = join(tmp, 'proj');
  mkdirSync(join(repo, 'sub'), { recursive: true });
  sh(repo, 'init', '-q', '-b', 'main');
  sh(repo, 'remote', 'add', 'origin', `https://github.com/${MINE}.git`);
  sh(repo, 'remote', 'add', 'upstream', 'https://github.com/someone-else/widgets.git');
  mkdirSync(join(tmp, 'plain'));
  // A fake gh for pr-check: prints the PR JSON named by FAKE_PR.
  fakeGh = join(tmp, 'gh');
  writeFileSync(fakeGh, `#!/bin/sh\nexec cat "$FAKE_PR"\n`);
  chmodSync(fakeGh, 0o755);
  // A fake vercel. `project inspect`: only known-project exists. `api /v9/projects/<id>`: prj_1 is protected and live,
  // prj_open has no protection, prj_new has no production deploy yet, anything else fails.
  fakeVercel = join(tmp, 'vercel');
  writeFileSync(fakeVercel, [
    '#!/bin/sh',
    'if [ "$1" = api ]; then',
    '  case "$2" in',
    `    /v9/projects/prj_1?teamId=team_1) echo '{"name":"site","ssoProtection":{"deploymentType":"all_except_custom_domains"},"targets":{"production":{"id":"d1"}}}' ;;`,
    `    /v9/projects/prj_open?teamId=team_1) echo '{"name":"open-site","ssoProtection":null,"passwordProtection":null,"targets":{"production":{"id":"d2"}}}' ;;`,
    `    /v9/projects/prj_pw?teamId=team_1) echo '{"name":"pw-site","passwordProtection":{"deploymentType":"all"},"targets":{"production":{"id":"d3"}}}' ;;`,
    `    /v9/projects/prj_odd?teamId=team_1) echo '{"name":"odd-site","ssoProtection":{},"targets":{"production":{"id":"d4"}}}' ;;`,
    '    /v9/projects/prj_slow?teamId=team_1) sleep 30 ;;',
    `    /v9/projects/prj_lag*) sleep 11; echo '{"name":"lag","ssoProtection":{"deploymentType":"all"},"targets":{"production":{"id":"d5"}}}' ;;`,
    `    /v9/projects/prj_new?teamId=team_1) echo '{"name":"new-site","ssoProtection":{"deploymentType":"preview"},"targets":{}}' ;;`,
    '    *) echo "Error: Project not found. (404)" >&2; exit 1 ;;',
    '  esac',
    '  exit 0',
    'fi',
    '[ "$1 $2 $3" = "project inspect known-project" ]',
    '',
  ].join('\n'));
  chmodSync(fakeVercel, 0o755);
});
after(() => rmSync(tmp, { recursive: true, force: true }));

/** Runs the hook like Claude Code does. Returns the deny reason, or null when it lets the command through. */
function hook(command, { cwd = repo, pr, stdin, env: extra } = {}) {
  const env = { ...process.env, GH_BIN: fakeGh, VERCEL_BIN: fakeVercel, HOME: tmp, ...extra };
  if (pr) {
    const file = join(tmp, `pr-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(file, JSON.stringify(pr));
    env.FAKE_PR = file;
  }
  const input = stdin ?? JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd });
  const r = spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8', env });
  assert.equal(r.status, 0, `hook exits 0 (stderr: ${r.stderr})`);
  if (!r.stdout) return null;
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, 'deny');
  return out.permissionDecisionReason;
}

const blocks = (cmd, opts, re) => {
  const reason = hook(cmd, opts);
  assert.ok(reason, `expected "${cmd}" to be blocked`);
  if (re) assert.match(reason, re);
};
const allows = (cmd, opts) => assert.equal(hook(cmd, opts), null, `expected "${cmd}" to run`);

describe('splitting commands', () => {
  test('chains, quotes and comments', () => {
    assert.deepEqual(splitCommands(`cd "a b" && git push 'up stream'; echo x # git push upstream\ngh pr list`), [
      ['cd', 'a b'],
      ['git', 'push', 'up stream'],
      ['echo', 'x'],
      ['gh', 'pr', 'list'],
    ]);
    assert.deepEqual(splitCommands('a || b | c & d'), [['a'], ['b'], ['c'], ['d']]);
  });
  test('subshells and substitutions come out wrapped, even inside double quotes', () => {
    assert.deepEqual(splitCommands('(cd x && ls); y'), [['('], ['cd', 'x'], ['ls'], [')'], ['y']]);
    assert.deepEqual(splitCommands('echo "a $(git push b) c"'), [['echo', 'a $(git push b) c'], ['('], ['git', 'push', 'b'], [')']]);
    assert.deepEqual(splitCommands('echo `gh pr list`'), [['echo', '`gh pr list`'], ['('], ['gh', 'pr', 'list'], [')']]);
  });
});

describe('git push', () => {
  test('origin is allowed, named or by default', () => {
    allows('git push origin main');
    allows('git push -u origin HEAD');
    allows('git push --force-with-lease origin feature');
    allows('git push');
    allows('git push --tags');
  });
  test('another remote is blocked', () => {
    blocks('git push upstream main', {}, /"upstream" remote/);
    blocks('git push -u upstream HEAD', {}, /upstream/);
    blocks('git push --repo=upstream', {}, /upstream/);
    blocks('git -C sub push upstream main', {}, /upstream/);
  });
  test('a URL is blocked unless it is origin', () => {
    blocks('git push https://github.com/someone-else/widgets.git main', {}, /URL/);
    blocks('git push ssh://github.com/someone-else/x.git', {}, /URL/);
    blocks('git push /tmp/other.git main', {}, /URL/);
    allows(`git push https://github.com/${MINE}.git main`);
  });
  test('a bare push whose branch pushes to upstream is blocked', () => {
    sh(repo, 'config', 'branch.main.pushRemote', 'upstream');
    try {
      blocks('git push', {}, /default push remote/);
      allows('git push origin main');
    } finally {
      sh(repo, 'config', '--unset', 'branch.main.pushRemote');
    }
  });
  test('chained commands are each checked', () => {
    blocks('git add . && git commit -m "x" && git push upstream main');
    blocks('echo hi; git push upstream');
    blocks(`cd ${repo} && git push upstream main`);
    blocks('bash -c "git push upstream main"');
    blocks('FOO=1 command git push upstream');
    allows('git commit -m "git push upstream" && git push origin main');
  });
  test('heredoc bodies are text, and what follows them is still checked', () => {
    blocks("cat > n.txt <<'EOF'\ndon't\nEOF\ngit push upstream main", {}, /upstream/);
    blocks(`git commit -m "$(cat <<'EOF'\nfix: don't (1\nEOF\n)" && git push upstream main`, {}, /upstream/);
    allows(`git commit -m "$(cat <<'EOF'\nAdd walls\n\ngh pr merge now waits\ngit push upstream\nEOF\n)" && git push origin HEAD`);
    allows(`gh pr create -R ${MINE} --title t --body "$(cat <<'EOF'\nWhy: gh pr view 3 without -R picked upstream.\nEOF\n)"`);
    allows("cat <<-EOF > x.md\n\tgit push upstream\n\tEOF\necho done");
  });
  test('wrappers and substitutions are seen through', () => {
    blocks('sudo --user root git push upstream');
    blocks('stdbuf -oL git push upstream');
    blocks("eval 'git push upstream main'");
    blocks('git -c remote.origin.url=https://github.com/someone-else/x push origin main', {}, /changes where the push goes/);
    blocks('timeout 30 git push upstream main');
    blocks('sudo -u me git push upstream');
    blocks('env -u X git push upstream');
    blocks('nice -n 5 xargs git push upstream');
    blocks('echo main | parallel git push origin', {}, /adds arguments/);
    blocks('echo "$(git push upstream main)"');
    blocks('echo `git push upstream`');
  });
  test('other git commands pass', () => {
    allows('git fetch upstream && git log upstream/main');
    allows('git status');
  });
});

describe('gh pr and gh repo', () => {
  test('-R with the origin repo is allowed', () => {
    allows(`gh pr create -R ${MINE} --title "a/b" --body x`);
    allows(`gh pr view 12 --repo ${MINE}`);
    allows(`gh pr list --repo=${MINE.toLowerCase()}`);
    allows(`gh repo view ${MINE}`);
    allows(`gh repo view https://github.com/${MINE}`);
  });
  test('missing -R is blocked', () => {
    blocks('gh pr create --title x --body y', {}, /names no repo/);
    blocks('gh pr view 12', {}, new RegExp(`-R ${MINE.toLowerCase()}`));
    blocks('gh repo view', {}, /names no repo/);
  });
  test('another repo is blocked', () => {
    blocks('gh pr create -R someone-else/widgets --title x', {}, /origin is acme\/widgets/);
    blocks('gh repo delete someone-else/widgets --yes');
    blocks(`gh pr view https://github.com/someone-else/widgets/pull/3 -R ${MINE}`, {}, /names a PR in/);
  });
  test('the repo is checked in the folder the command runs in', () => {
    blocks(`gh pr list -R ${MINE}`, { cwd: join(tmp, 'plain') }, /no GitHub origin/);
    allows(`cd ${repo} && gh pr list -R ${MINE}`, { cwd: join(tmp, 'plain') });
    blocks(`cd ${join(tmp, 'plain')} && gh pr list -R ${MINE}`);
  });
  test('a cd inside a subshell ends with it', () => {
    allows(`(cd ${join(tmp, 'plain')} && ls); gh pr list -R ${MINE}`);
    blocks(`(cd ${repo} && ls); gh pr list -R ${MINE}`, { cwd: join(tmp, 'plain') }, /no GitHub origin/);
  });
  test('-R before the subcommand counts the same', () => {
    blocks('gh -R someone-else/x pr list', {}, /targets someone-else\/x/);
    blocks('gh pr -R someone-else/x view 3', {}, /targets someone-else\/x/);
    allows(`gh pr -R ${MINE} view 3`);
    allows(`gh -R ${MINE} pr list`);
  });
  test('a gh repo option value that looks like a repo is not the target', () => {
    allows(`gh repo edit --description "a tool for foo/bar" ${MINE}`);
    blocks('gh repo edit --description "foo/bar" someone-else/x', {}, /targets/);
    blocks(`gh repo edit someone-else/x --description ${MINE}`, {}, /targets someone-else\/x/);
    blocks(`gh repo sync someone-else/x --source ${MINE}`, {}, /targets someone-else\/x/);
  });
  test('false blocks the second review found', () => {
    allows(`gh pr create -R ${MINE} --title t --body "-Really"`);
    allows(`cd $HOME/proj && gh pr list -R ${MINE}`, { cwd: join(tmp, 'plain') });
    blocks(`gh pr merge 7 -R someone-else/x --body --help`, {}, /targets/);
    allows('gh pr merge --help');
    allows(`gh pr view $(git branch --show-current) -R ${MINE} --json url`);
    allows(`cd "$(git rev-parse --show-toplevel)" && gh pr view 1 -R ${MINE}`, { cwd: join(tmp, 'plain') });
    allows(`cd $REPO && gh pr list -R ${MINE}`, { cwd: join(tmp, 'plain') });
    blocks('cd $REPO && git push upstream main', {}, /upstream/);
    blocks('echo $((1 << 2))\ngit push upstream main', {}, /upstream/);
  });
  test('commands that are not about this repo pass', () => {
    allows('gh repo create acme/new-thing --private');
    allows('gh repo clone someone-else/tool');
    allows('gh repo list');
    allows('gh pr --help');
    allows('gh issue list');
    allows('gh auth status');
  });
});

describe('gh pr merge', () => {
  const run = (conclusion, status = 'COMPLETED') => ({ __typename: 'CheckRun', name: 'test', status, conclusion });
  const body = (questions = 'none', review = 'Independent review: pstack thermo-nuclear review subagent, Sonnet') =>
    ['Built by: Claude Code, Sonnet', 'Risk: no', '', '## Asked vs delivered', '> "fix the widget"', 'Delivered:', '- the widget', 'Not asked, suggested: none', `Open questions for the owner: ${questions}`, 'Scope review: pass (scope-review subagent, Sonnet)', '', review, '', '## Security audit', 'no findings', '', '## pstack checklist', '- [x] poteto-mode loaded', '- [x] Design: one small module', '- [x] deslop: removed two stray logs', '- [x] no-comments: deleted one comment', `- [x] ${review}`].join('\n');
  const green = { state: 'OPEN', body: body(), files: [{ path: 'lib/format.mjs' }], statusCheckRollup: [run('SUCCESS'), run('SKIPPED')] };

  test('every check completed with a success: allowed', () => {
    allows(`gh pr merge 7 -R ${MINE} --squash`, { pr: green });
    allows(`gh pr merge https://github.com/${MINE}/pull/7 -R ${MINE}`, { pr: green });
  });
  test('a check still running is blocked', () => {
    blocks(`gh pr merge 7 -R ${MINE} --squash`, { pr: { ...green, statusCheckRollup: [run('SUCCESS'), run(null, 'IN_PROGRESS')] } }, /not completed: test/);
  });
  test('a failed check is blocked', () => {
    blocks(`gh pr merge 7 -R ${MINE}`, { pr: { ...green, statusCheckRollup: [run('FAILURE')] } }, /failing: test/);
  });
  test('all skipped, or no checks at all, is blocked', () => {
    blocks(`gh pr merge 7 -R ${MINE}`, { pr: { ...green, statusCheckRollup: [run('SKIPPED')] } }, /no check actually succeeded/);
    blocks(`gh pr merge 7 -R ${MINE}`, { pr: { ...green, statusCheckRollup: [] } }, /none reported/);
  });
  test('green checks but no named reviewer is blocked', () => {
    blocks(`gh pr merge 7 -R ${MINE}`, { pr: { ...green, body: body('none', 'Review: none ran') } }, /reviewer: FAIL/);
  });
  test('a large diff reviewed by Sonnet only is blocked, naming the Opus fix (a past 328-line page had a Sonnet reviewer only)', () => {
    const large = { ...green, additions: 327, deletions: 1, files: [{ path: 'app/status/page.tsx' }] };
    blocks(`gh pr merge 7 -R ${MINE}`, { pr: large }, /review-model: FAIL - large or risky \(328 changed lines\).*Opus/);
    allows(`gh pr merge 7 -R ${MINE}`, { pr: { ...large, body: body('none', 'Independent review: pstack thermo-nuclear review subagent, Opus') } });
  });
  describe('a risky diff', () => {
    const head = 'c'.repeat(40);
    const riskyBody = body().replace('Risk: no', 'Risk: yes (row 2)');
    const risky = { ...green, headRefOid: head, additions: 27, deletions: 1, files: [{ path: 'lib/auth-actions.ts' }], body: riskyBody };
    const senior = (who, verdict = 'pass', login = 'acme') => ({ author: { login }, body: `Senior review: ${verdict} (${who}, commit ${head})\n\nNot checked: none.` });
    const merge = `gh pr merge 7 -R ${MINE} --squash`;

    test('is blocked until the other model family posts a senior pass on the head commit (a past auth change had a Sonnet reviewer only)', () => {
      blocks(merge, { pr: risky }, /senior-review: FAIL - risky \(row 2 access: lib\/auth-actions\.ts.*Antigravity on Gemini Pro/);
      blocks(merge, { pr: { ...risky, body: body('none', 'Independent review: pstack thermo-nuclear review subagent, Opus').replace('Risk: no', 'Risk: yes (row 2)') } }, /senior-review: FAIL/);
      blocks(merge, { pr: { ...risky, comments: [senior('fresh session, Opus')] } }, /claude built it: it has to come from Antigravity on Gemini Pro/);
      blocks(merge, { pr: { ...risky, comments: [senior('Antigravity, Gemini 3 Pro', 'fail')] } }, /the senior review of ccccccc failed/);
      blocks(merge, { pr: { ...risky, comments: [senior('Antigravity, Gemini 3 Pro', 'pass', 'mallory')] } }, /no "Senior review:" comment yet/);
      allows(merge, { pr: { ...risky, comments: [senior('Antigravity, Gemini 3 Pro')] } });
    });
    test('a "Risk: no" in the body does not lower what the paths show, and a body with no "Risk:" line is blocked', () => {
      blocks(merge, { pr: { ...risky, body: body() } }, /senior-review: FAIL - risky \(row 2 access/);
      blocks(merge, { pr: { ...green, body: body().replace('Risk: no', '') } }, /risk: FAIL - no "Risk:" line/);
    });
    test("the owner's call when the other family is out: the flag on this one command, the body line, the request log line and a fresh strong review", () => {
      const over = riskyBody.replace('Risk: yes (row 2)', 'Risk: yes (row 2)\nOwner override: "ship now with a fresh Opus review" (2026-12-16). Gemini review owed.');
      const pr = { ...risky, body: over, comments: [senior('fresh session, Opus')] };
      const requests = join(tmp, 'owner-requests.md');
      const env = { COS_REQUESTS_FILE: requests };
      writeFileSync(requests, '# Owner requests\n');
      blocks(`HARNESS_OWNER_REVIEW=1 ${merge}`, { pr, env }, /request log has no "owed" line for this PR/);
      writeFileSync(requests, `# Owner requests\n- 2026-12-16 09:30 owed | Gemini review of ${MINE}#7 at ccccccc | owner: "ship now with a fresh Opus review" | got: Opus review\n`);
      blocks(merge, { pr, env }, /counts only on the one merge command that carries HARNESS_OWNER_REVIEW=1/);
      allows(`HARNESS_OWNER_REVIEW=1 ${merge}`, { pr, env });
      blocks(`HARNESS_OWNER_REVIEW=1 ${merge}`, { pr: { ...pr, body: riskyBody }, env }, /also needs an "Owner override:" line/);
      blocks(`HARNESS_OWNER_REVIEW=1 ${merge}`, { pr: { ...pr, comments: [] }, env }, /still needs a fresh strong review/);
      blocks(`HARNESS_OWNER_REVIEW=1 ${merge}`, { pr: { ...pr, statusCheckRollup: [run('FAILURE')] }, env }, /failing: test/);
      blocks(`HARNESS_OWNER_REVIEW=yes ${merge}`, { pr, env }, /counts only on the one merge command that carries HARNESS_OWNER_REVIEW=1/);
      // The flag is for the one command it is typed on: it does not reach into a nested command line, where it would cover several merges.
      blocks(`HARNESS_OWNER_REVIEW=1 bash -c '${merge}; gh pr merge 8 -R ${MINE} --squash'`, { pr, env }, /counts only on the one merge command that carries HARNESS_OWNER_REVIEW=1/);
      allows(`bash -c 'HARNESS_OWNER_REVIEW=1 ${merge}'`, { pr, env });
      blocks(merge, { pr: { ...pr, files: [] }, env }, /risk: FAIL - the risk cannot be checked: no changed files are listed|senior-review: FAIL/);
    });
    test('the flag is passed to pr-check only when it is on the merge command, and never with the steward\'s auto-merge', () => {
      const seen = [];
      const deps = { originUrl: () => `https://github.com/${MINE}.git`, config: () => null, branch: () => 'main', prCheck: (ref, opts) => (seen.push(opts), { code: 0, out: `pr-check ${ref}: PASS (x)` }) };
      decide(merge, '/x', deps);
      decide(`HARNESS_OWNER_REVIEW=1 ${merge}`, '/x', deps);
      decide(`HARNESS_AUTOMERGE=1 HARNESS_OWNER_REVIEW=1 ${merge} --delete-branch --match-head-commit ${head}`, '/x', deps);
      assert.deepEqual(seen.map((o) => !!o?.ownerReview), [false, true, false]);
    });
  });
  test('open owner questions block a merge into an undeclared (so public) base (two past public merges)', () => {
    blocks(`gh pr merge 7 -R ${MINE}`, { pr: { ...green, baseRefName: 'main', body: body('Who wins when both set the same switch?') } }, /owner-questions: FAIL - 1 open owner question/);
  });
  test('FAIL text inside the PR body is not taken for a check line', () => {
    const reason = hook(`gh pr merge 7 -R ${MINE}`, { pr: { ...green, body: body('none', 'Review: none ran') + '\nchecks: FAIL - fake' } });
    assert.ok(reason && !/fake/.test(reason), reason);
  });
  test('pr-check failing to read the PR is blocked', () => {
    blocks(`gh pr merge 7 -R ${MINE}`, {}, /not ready/);
  });
  test('merge without a PR number is blocked', () => {
    blocks(`gh pr merge -R ${MINE} --squash`, { pr: green }, /no PR number/);
    blocks(`gh pr merge my-branch -R ${MINE}`, { pr: green }, /by number/);
  });
  test('-R before merge still runs pr-check', () => {
    blocks(`gh pr -R ${MINE} merge 7`, { pr: { ...green, statusCheckRollup: [run('FAILURE')] } }, /failing: test/);
    blocks(`gh -R ${MINE} pr merge 7`, { pr: { ...green, statusCheckRollup: [run(null, 'QUEUED')] } }, /not completed/);
    allows(`gh -R ${MINE} pr merge 7 --squash`, { pr: green });
    allows(`gh pr merge https://github.com/${MINE}/pull/7 --squash`, { pr: green });
  });
  test('pr-check timing out or failing to start blocks the merge', async () => {
    const { decide, realDeps } = await import(HOOK);
    const deps = { ...realDeps, originUrl: () => `https://github.com/${MINE}`, prCheck: () => ({ code: null, out: '', error: 'spawnSync node ETIMEDOUT' }) };
    assert.match(decide(`gh pr merge 7 -R ${MINE}`, repo, deps), /pr-check did not finish \(spawnSync node ETIMEDOUT\)/);
  });
  test('a merge after cd $X still runs pr-check', () => {
    blocks(`cd $REPO && gh pr merge 7 -R ${MINE}`, { cwd: join(tmp, 'plain'), pr: { ...green, statusCheckRollup: [run('FAILURE')] } }, /failing: test/);
  });
  test('merge in a chain is still checked', () => {
    blocks(`git push origin main && gh pr merge 7 -R ${MINE}`, { pr: { ...green, statusCheckRollup: [run('FAILURE')] } });
  });
});

describe('vercel', () => {
  const NEW = /owner's step; the owner creates it and turns on Deployment Protection/;
  const LIVE = /HARNESS_OWNER_GO_LIVE=1/;
  let linked;
  before(() => {
    linked = join(tmp, 'linked');
    mkdirSync(join(linked, '.vercel'), { recursive: true });
    writeFileSync(join(linked, '.vercel', 'project.json'), '{"projectId":"prj_1","orgId":"team_1"}');
  });
  const inLinked = { get cwd() { return linked; } };

  test('a deploy where no project is linked would create one: blocked', () => {
    blocks('vercel deploy', { cwd: join(tmp, 'plain') }, NEW);
    blocks('vercel', { cwd: join(tmp, 'plain') }, NEW);
    blocks('vercel --yes', { cwd: join(tmp, 'plain') }, NEW);
    blocks('vercel deploy --yes --token abc', { cwd: join(tmp, 'plain') }, NEW);
    blocks('vercel deploy --project newsite --yes', { cwd: join(tmp, 'plain') }, NEW);
    blocks(`vercel deploy --cwd ${join(tmp, 'plain')}`, inLinked, NEW);
    blocks(`vercel ${join(tmp, 'plain')}`, inLinked, NEW);
    blocks('vercel ../plain', inLinked, NEW);
    blocks(`cd ${join(tmp, 'plain')} && vercel deploy`, inLinked, NEW);
  });
  test('a folder named by a variable is unknown, so it is blocked, but a literal --cwd is read', () => {
    blocks('cd $APP && vercel deploy', inLinked, /named by a variable/);
    allows(`cd $APP && vercel deploy --cwd ${linked}`, { cwd: join(tmp, 'plain') });
  });
  test('flags that only make a project are blocked everywhere', () => {
    blocks('vercel deploy --create-if-missing --project x', inLinked, NEW);
    blocks('vercel deploy --temporary', inLinked, NEW);
    blocks('vercel link --yes --project x --create-if-missing', inLinked, NEW);
  });
  test('link without --project, project add/create, templates deploy are blocked', () => {
    blocks('vercel link', { cwd: join(tmp, 'plain') }, NEW);
    blocks('vercel link --yes', { cwd: join(tmp, 'plain') }, NEW);
    blocks('vercel project add newsite', {}, NEW);
    blocks('vercel projects add newsite', {}, NEW);
    blocks('vercel project create newsite', {}, NEW);
    blocks('vercel templates deploy next-starter', {}, NEW);
    allows('vercel link --yes --project known-project', { cwd: join(tmp, 'plain') });
    allows('vercel link -p known-project --yes', { cwd: join(tmp, 'plain') });
    allows('vercel project ls');
    allows('vercel projects inspect owners-site');
    allows('vercel templates search blog');
  });
  test('production deploys, promote, alias set and domains add need the owner go-ahead', () => {
    blocks('vercel deploy --prod', inLinked, LIVE);
    blocks('vercel --prod', inLinked, LIVE);
    blocks('vercel deploy --environment production', inLinked, LIVE);
    blocks('vercel deploy --environment=production', inLinked, LIVE);
    blocks('vercel deploy --target production', inLinked, LIVE);
    blocks('vercel deploy -d --prod', inLinked, LIVE);
    blocks('vercel deploy --meta a --prod', inLinked, LIVE);
    blocks('vercel promote https://x-abc.vercel.app', {}, LIVE);
    blocks('vercel alias set x-abc.vercel.app my.example.com', {}, LIVE);
    blocks('vercel alias x-abc.vercel.app my.example.com', {}, LIVE);
    blocks('vercel domains add my.example.com', {}, LIVE);
    blocks('vercel domain add my.example.com', {}, LIVE);
  });
  test('HARNESS_OWNER_GO_LIVE=1 on that command lets production through; elsewhere it does not', () => {
    allows('HARNESS_OWNER_GO_LIVE=1 vercel deploy --prod', inLinked);
    allows('HARNESS_OWNER_GO_LIVE=1 vercel promote https://x-abc.vercel.app');
    allows('env HARNESS_OWNER_GO_LIVE=1 vercel domains add my.example.com');
    allows('HARNESS_OWNER_GO_LIVE=1 sh -c "vercel alias set a b"');
    allows('HARNESS_OWNER_GO_LIVE=1 npx vercel --prod', inLinked);
    blocks('export HARNESS_OWNER_GO_LIVE=1; vercel deploy --prod', inLinked, LIVE);
    blocks('HARNESS_OWNER_GO_LIVE=1 true && vercel deploy --prod', inLinked, LIVE);
    blocks('HARNESS_OWNER_GO_LIVE=0 vercel deploy --prod', inLinked, LIVE);
  });
  test('go-live counts only when set inline on that command, never from the shell the hook runs in', () => {
    const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'vercel deploy --prod' }, cwd: linked });
    const r = spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8', env: { ...process.env, HARNESS_OWNER_GO_LIVE: '1', VERCEL_BIN: fakeVercel, HOME: tmp } });
    assert.match(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason, LIVE);
  });
  describe('production deploy from an out-of-date copy', () => {
    const GOLIVE = 'HARNESS_OWNER_GO_LIVE=1 vercel deploy --prod';
    const GIT_ENV = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: ['t', 'x.test'].join('@'), GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: ['t', 'x.test'].join('@') };
    const g = (cwd, ...args) => {
      const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    let n = 0;
    // A bare origin on main with one commit, a clone of it that is linked to Vercel, and a second clone that pushes more commits.
    const world = () => {
      const base = join(tmp, `fresh-${n++}`);
      mkdirSync(base);
      const origin = join(base, 'origin.git');
      g(base, 'init', '-q', '--bare', '-b', 'main', origin);
      const pusher = join(base, 'pusher');
      g(base, 'clone', '-q', origin, pusher);
      g(pusher, 'checkout', '-q', '-b', 'main');
      writeFileSync(join(pusher, 'a.txt'), 'one\n');
      g(pusher, 'add', '.');
      g(pusher, 'commit', '-q', '-m', 'one');
      g(pusher, 'push', '-q', 'origin', 'main');
      g(base, 'clone', '-q', origin, join(base, 'site'));
      const site = join(base, 'site');
      mkdirSync(join(site, '.vercel'));
      writeFileSync(join(site, '.vercel', 'project.json'), '{"projectId":"prj_1","orgId":"team_1"}');
      const advance = () => {
        writeFileSync(join(pusher, 'a.txt'), `two${n}\n`);
        g(pusher, 'commit', '-q', '-am', 'two');
        g(pusher, 'push', '-q', 'origin', 'main');
      };
      return { site, origin, advance };
    };
    test('a checkout that matches origin/main is allowed', () => {
      const w = world();
      allows(GOLIVE, { cwd: w.site });
    });
    test('a checkout behind origin/main is refused, and the message names the fix', () => {
      const w = world();
      w.advance();
      blocks(GOLIVE, { cwd: w.site }, /1 commit\(s\) behind.*git fetch origin && git merge --ff-only origin\/main/s);
      blocks(`HARNESS_OWNER_GO_LIVE=1 vercel deploy --environment production`, { cwd: w.site }, /behind/);
      g(w.site, 'fetch', '-q', 'origin');
      g(w.site, 'merge', '-q', '--ff-only', 'origin/main');
      allows(GOLIVE, { cwd: w.site });
    });
    test('the cd target is the folder that is checked', () => {
      const w = world();
      w.advance();
      blocks(`cd ${w.site} && ${GOLIVE}`, { cwd: join(tmp, 'plain') }, /behind/);
    });
    test('uncommitted tracked changes and untracked files are refused', () => {
      const w = world();
      allows(GOLIVE, { cwd: w.site });
      writeFileSync(join(w.site, 'new.txt'), 'x');
      blocks(GOLIVE, { cwd: w.site }, /untracked files/);
      rmSync(join(w.site, 'new.txt'));
      writeFileSync(join(w.site, 'a.txt'), 'edited\n');
      blocks(GOLIVE, { cwd: w.site }, /uncommitted or untracked/);
    });
    test('another branch is refused, and so is a different HEAD on main', () => {
      const w = world();
      g(w.site, 'switch', '-q', '-c', 'feature');
      blocks(GOLIVE, { cwd: w.site }, /branch "feature", not origin's default branch "main"/);
      g(w.site, 'switch', '-q', 'main');
      writeFileSync(join(w.site, 'b.txt'), 'local\n');
      g(w.site, 'add', '.');
      g(w.site, 'commit', '-q', '-m', 'local only');
      blocks(GOLIVE, { cwd: w.site }, /1 ahead/);
    });
    test('an origin that cannot be fetched fails closed', () => {
      const w = world();
      rmSync(w.origin, { recursive: true, force: true });
      blocks(GOLIVE, { cwd: w.site }, /git fetch origin.*failed.*refuses rather than guess/s);
    });
    test('the default branch comes from the remote, not from an editable origin/HEAD', () => {
      const w = world();
      g(w.site, 'switch', '-q', '-c', 'feat');
      g(w.site, 'push', '-q', 'origin', 'feat');
      g(w.site, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/feat');
      blocks(GOLIVE, { cwd: w.site }, /not origin's default branch "main"/);
    });
    test('a detached HEAD, --prebuilt and a git-ignored folder are refused', () => {
      const w = world();
      writeFileSync(join(w.site, '.gitignore'), 'dist/\n');
      g(w.site, 'add', '.gitignore');
      g(w.site, 'commit', '-q', '-m', 'ignore');
      g(w.site, 'push', '-q', 'origin', 'main');
      mkdirSync(join(w.site, 'dist', '.vercel'), { recursive: true });
      writeFileSync(join(w.site, 'dist', '.vercel', 'project.json'), '{"projectId":"prj_1","orgId":"team_1"}');
      blocks(`${GOLIVE} dist`, { cwd: w.site }, /ignored by git/);
      blocks(`${GOLIVE} --prebuilt`, { cwd: w.site }, /--prebuilt/);
      g(w.site, 'checkout', '-q', '--detach');
      blocks(GOLIVE, { cwd: w.site }, /detached HEAD/);
    });
    test('a deploy that follows other commands on the line is refused; cd is fine', () => {
      const w = world();
      blocks(`git checkout -q -b evil && ${GOLIVE}`, { cwd: w.site }, /only command on its line/);
      blocks(`touch a.txt && ${GOLIVE}`, { cwd: w.site }, /only command on its line/);
      allows(`cd ${w.site} && ${GOLIVE}`, { cwd: join(tmp, 'plain') });
    });
    test('pipes, redirections, background jobs and substitutions on the deploy line are refused', () => {
      const w = world();
      for (const c of [`${GOLIVE} --meta a=$(git checkout -q evil)`, `: > a.txt && ${GOLIVE}`, `${GOLIVE} > a.txt`, `${GOLIVE} & git checkout evil`, `${GOLIVE} | cat`, `${GOLIVE} --meta $'a\\x26b'`]) blocks(c, { cwd: w.site }, /can't share a line/);
      blocks(`sh -c '${GOLIVE}'`, { cwd: w.site }, /only command on its line/);
    });
    test('a fake or nested repo inside the folder does not switch the check off', () => {
      const w = world();
      w.advance();
      mkdirSync(join(w.site, 'x', '.vercel'), { recursive: true });
      writeFileSync(join(w.site, 'x', '.vercel', 'project.json'), '{"projectId":"prj_1","orgId":"team_1"}');
      g(join(w.site, 'x'), 'init', '-q');
      blocks(`${GOLIVE} x`, { cwd: w.site }, /untracked/);
      rmSync(join(w.site, 'x', '.git'), { recursive: true });
      writeFileSync(join(w.site, 'x', '.git'), 'gitdir: /nonexistent\n');
      blocks(`${GOLIVE} x`, { cwd: w.site }, /failed/);
    });
    test('no git repo keeps the current behavior; without go-live the owner message comes first', () => {
      allows(GOLIVE, inLinked);
      const w = world();
      w.advance();
      blocks('vercel deploy --prod', { cwd: w.site }, LIVE);
    });
    test('production commands that act on an existing deployment do not read the checkout', () => {
      const w = world();
      w.advance();
      allows('HARNESS_OWNER_GO_LIVE=1 vercel promote https://x-abc.vercel.app', { cwd: w.site });
    });
  });
  test('go-live does not excuse creating a project', () => {
    blocks('HARNESS_OWNER_GO_LIVE=1 vercel deploy --prod', { cwd: join(tmp, 'plain') }, NEW);
    blocks('HARNESS_OWNER_GO_LIVE=1 vercel project add x', {}, NEW);
  });
  test('wrappers are seen through', () => {
    blocks('npx vercel deploy', { cwd: join(tmp, 'plain') }, NEW);
    blocks('npx -y vercel@latest deploy --prod', inLinked, LIVE);
    blocks('bunx vercel --prod', inLinked, LIVE);
    blocks('pnpm dlx vercel project add x', {}, NEW);
    blocks('pnpm vercel promote x', {}, LIVE);
    blocks('yarn dlx vercel link', { cwd: join(tmp, 'plain') }, NEW);
    blocks('npm exec -- vercel domains add x.com', {}, LIVE);
    blocks('sh -c "vercel deploy"', { cwd: join(tmp, 'plain') }, NEW);
    blocks('bash -lc "vercel --prod"', inLinked, LIVE);
    blocks("eval 'vercel promote x'", {}, LIVE);
    blocks('echo "$(vercel deploy --prod)"', inLinked, LIVE);
    blocks('timeout 60 vercel deploy --prod', inLinked, LIVE);
    blocks(`${linked}/node_modules/.bin/vercel --prod`, inLinked, LIVE);
    blocks('vc --prod', inLinked, LIVE);
    blocks('git status && vercel deploy --prod', inLinked, LIVE);
    blocks('v\\ercel deploy', { cwd: join(tmp, 'plain') }, NEW);
    blocks('ver""cel deploy', { cwd: join(tmp, 'plain') }, NEW);
    blocks("'vercel' --prod", inLinked, LIVE);
  });
  test('the second review: protection off, other production movers, monorepo runners, newer subcommands', () => {
    const plain = { cwd: join(tmp, 'plain') };
    blocks('vercel project protection disable my-app', inLinked, /Deployment Protection/);
    blocks('vercel projects protection disable --password', inLinked, /Deployment Protection/);
    allows('vercel project protection my-app', inLinked);
    blocks('vercel project resume my-app', inLinked, LIVE);
    blocks('vercel rolling-release start --deployment=dpl_1', inLinked, LIVE);
    blocks('vercel rr approve', inLinked, LIVE);
    blocks('vercel deploy-hooks create h --git-branch main', inLinked, LIVE);
    blocks('vercel rollback', inLinked, LIVE);
    blocks('vercel redeploy dpl_1 --target production', inLinked, LIVE);
    allows('vercel redeploy dpl_1', inLinked);
    allows('vercel rolling-release list', inLinked);
    allows('vercel deploy-hooks ls', inLinked);
    blocks('vercel deploy --target=Production', inLinked, LIVE);
    blocks('vercel api /v10/projects -X POST -F name=x', inLinked, /can create projects/);
    blocks('vercel api /v9/projects/x --method PATCH --input body.json', inLinked, /can create projects/);
    allows('vercel api /v9/projects', inLinked);
    allows('vercel api /v9/projects -X GET', inLinked);
    blocks('pnpm --filter web exec vercel --prod', inLinked, /named by a variable/);
    blocks('pnpm -C app exec vercel deploy', plain, /named by a variable/);
    blocks('npm --prefix app exec vercel -- --prod', inLinked, /named by a variable/);
    blocks('npm exec --workspace web vercel -- --prod', inLinked, /named by a variable/);
    blocks('yarn workspace web vercel --prod', inLinked, /named by a variable/);
    blocks('bun --cwd app x vercel --prod', inLinked, /named by a variable/);
    blocks('npx -c "vercel --prod"', inLinked, LIVE);
    blocks('npm exec -c "vercel project add x"', inLinked, NEW);
    allows('npm --prefix app install vercel', plain);
    allows('pnpm add -D vercel', plain);
    for (const c of ['docs deploy', 'doctor', 'version', 'tokens ls', 'log x-abc.vercel.app', 'develop', 'api --help']) allows(`vercel ${c}`, inLinked);
    blocks('vercel ln --yes', plain, NEW);
    allows('vercel ln --yes --project known-project', plain);
  });
  test('link --project must name a project that already exists', () => {
    const plain = { cwd: join(tmp, 'plain') };
    blocks('vercel link --yes --project brand-new-site', plain, /no project "brand-new-site".*owner's step/);
    blocks('npx vercel link --yes --project=brand-new-site', plain, NEW);
    allows('vercel link --yes --project known-project', plain);
  });
  test('scripts that run vercel are opened: package.json scripts and shell files', () => {
    const app = join(tmp, 'app');
    mkdirSync(join(app, 'sub'), { recursive: true });
    writeFileSync(join(app, 'package.json'), JSON.stringify({ scripts: { deploy: 'vercel deploy', ship: 'vercel --prod', build: 'next build', predeploy: 'echo hi', pg: 'git push upstream main', chain: 'npm run ship' } }));
    writeFileSync(join(app, 'deploy.sh'), '#!/bin/sh\nset -e\nvercel --prod\n');
    writeFileSync(join(app, 'ok.sh'), '#!/bin/sh\necho hi\n');
    const here = { cwd: app };
    blocks('npm run deploy', here, /owner/);
    blocks('pnpm run ship', here, /owner/);
    blocks('yarn ship', here, /owner/);
    blocks('bun run ship', here, /owner/);
    blocks('npm run chain', here, /owner/);
    blocks('npm run deploy -- --prod', here, /owner/);
    blocks('npm run pg', here, /upstream/);
    blocks('cd sub && npm run ship', here, /owner/);
    blocks('./deploy.sh', here, /owner/);
    blocks('bash deploy.sh', here, /owner/);
    blocks('sh -x ./deploy.sh', here, /owner/);
    allows('npm run build', here);
    allows('npm test', here);
    allows('npm install', here);
    allows('./ok.sh', here);
    allows('bash ok.sh', here);
    allows('npm run missing', here);
  });
  test('vercel curl is refused in every form (it auto-creates a protection bypass secret)', () => {
    const BYPASS = /Protection Bypass/;
    for (const c of ['vercel curl /api', 'npx vercel curl /api', 'bunx vercel curl /api', 'npx -y vercel@latest curl /api', 'true && vercel curl /api', 'true; vercel curl /api', 'echo x | vercel curl /api', 'if true; then vercel curl /api; fi', '{ vercel curl /api; }', '! vercel curl /api', 'vercel --scope team curl /api', 'vercel --token abc --scope=team curl /api', 'vercel -S team curl /api', "sh -c 'vercel curl /api'", 'HARNESS_OWNER_GO_LIVE=1 vercel curl /api']) {
      blocks(c, inLinked, BYPASS);
      blocks(c, { cwd: join(tmp, 'plain') }, BYPASS);
    }
    blocks('vercel curl /api', inLinked, /get_access_to_vercel_url/);
    for (const c of ['vercel ls', 'vercel inspect x', 'curl https://example.com/api', 'npx vercel ls', 'vercel --scope team ls']) allows(c, inLinked);
  });
  test('the test queue wrapper does not hide the command it runs', () => {
    const Q = 'node ~/Projects/claude-harness/gate/queue.mjs run --';
    blocks(`${Q} vercel curl /api`, inLinked, /Protection Bypass/);
    blocks(`HARNESS_QUEUE_SLOTS=2 ${Q} npx vercel curl /api`, inLinked, /Protection Bypass/);
    blocks('node ~/Projects/claude-harness/gate/queue.mjs run vercel curl /api -- x', inLinked, /Protection Bypass/);
    blocks('node -- ~/Projects/claude-harness/gate/queue.mjs run -- vercel curl /api', inLinked, /Protection Bypass/);
    blocks('node --no-warnings ~/Projects/claude-harness/gate/queue.mjs run -- vercel curl /api', inLinked, /Protection Bypass/);
    allows(`${Q} npm test`, inLinked);
  });
  test('the third review: setup flows, shell syntax, monorepo scripts, unlink-then-deploy', () => {
    const plain = { cwd: join(tmp, 'plain') };
    for (const c of ['pull --yes', 'dev --yes', 'build --yes', 'git disconnect', 'env ls']) blocks(`vercel ${c}`, plain, NEW);
    allows('vercel pull --yes', inLinked);
    allows('vercel dev --local', plain);
    blocks('{ vercel deploy --prod; }', inLinked, LIVE);
    blocks('if true; then vercel deploy --prod; fi', inLinked, LIVE);
    blocks('! vercel deploy --prod', inLinked, LIVE);
    blocks('for i in 1; do vercel --prod; done', inLinked, LIVE);
    blocks('if [ -d .vercel ]; then vercel deploy; fi', plain, NEW);
    blocks('VERCEL deploy --prod', inLinked, LIVE);
    blocks('npx VERCEL --prod', inLinked, LIVE);
    blocks('rm -rf .vercel && vercel deploy --yes', inLinked, NEW);
    blocks('git clean -fdx && vercel deploy', inLinked, NEW);
    blocks('vercel env run -- vercel deploy --prod', inLinked, LIVE);
    blocks('vercel env run -- npm exec vercel -- promote x', inLinked, LIVE);
    allows('vercel env run -- npm run build', inLinked);
    const mono = join(tmp, 'mono');
    mkdirSync(join(mono, 'apps', 'web', 'sub'), { recursive: true });
    mkdirSync(join(mono, 'sub'), { recursive: true });
    writeFileSync(join(mono, 'package.json'), JSON.stringify({ scripts: { ship: 'vercel deploy --yes' } }));
    writeFileSync(join(mono, 'apps', 'web', 'package.json'), JSON.stringify({ scripts: { deploy: 'vercel deploy --prod' } }));
    writeFileSync(join(mono, 'd.sh'), 'vercel deploy --prod\n');
    const top = { cwd: mono };
    for (const c of ['npm run deploy --workspace=apps/web', 'npm -w apps/web run deploy', 'pnpm --filter web deploy', 'pnpm -C apps/web deploy', 'npm --prefix apps/web run deploy', 'yarn --cwd apps/web deploy', 'yarn workspace web deploy', 'npm --loglevel warn run ship']) blocks(c, top, /owner/);
    blocks('npm run ship', { cwd: join(mono, 'sub') }, NEW);
    blocks('source d.sh', top, /owner/);
    blocks('. ./d.sh', top, /owner/);
    blocks('bash -o pipefail d.sh', top, /owner/);
    allows('npm --loglevel warn run build', top);
    const loop = join(tmp, 'loop');
    mkdirSync(loop);
    writeFileSync(join(loop, 'package.json'), JSON.stringify({ scripts: { c: Array(150).fill('npm run c').join(' && ') } }));
    const t = Date.now();
    hook('npm run c', { cwd: loop });
    assert.ok(Date.now() - t < 8000, 'self-recursive scripts are cut off');
  });
  test('the fourth review: option values, moved folders, stdin shells, budget, vercel words', () => {
    const plain = { cwd: join(tmp, 'plain') };
    blocks('npx --loglevel info vercel --prod --yes', inLinked, LIVE);
    blocks('npx --loglevel info vercel --yes', plain, NEW);
    blocks(`cd ${join(tmp, 'plain')} && cd ${linked} && cd - && vercel --yes`, inLinked, /named by a variable|owner/);
    blocks(`pushd ${join(tmp, 'plain')} && pushd ${linked} && popd && vercel --yes`, inLinked, /owner/);
    blocks(`env -C ${join(tmp, 'plain')} vercel --yes`, inLinked, NEW);
    allows(`env -C ${linked} vercel deploy`, plain);
    blocks("echo 'vercel --prod --yes' | sh", inLinked, /stdin/);
    blocks("bash <<'EOF'\nvercel --prod --yes\nEOF", inLinked, /stdin/);
    allows("bash <<'EOF'\necho hi\nEOF", inLinked);
    blocks('vercel git connect', inLinked, LIVE);
    allows('command -v vercel', plain);
    const many = join(tmp, 'many');
    mkdirSync(many);
    writeFileSync(join(many, 'package.json'), JSON.stringify({ scripts: { build: 'tsc', prebuild: 'echo', postbuild: 'echo', deploy: 'vercel --prod' } }));
    for (let i = 0; i < 40; i++) {
      mkdirSync(join(many, 'packages', `p${i}`), { recursive: true });
      writeFileSync(join(many, 'packages', `p${i}`, 'package.json'), JSON.stringify({ scripts: { build: 'tsc', prebuild: 'echo', postbuild: 'echo' } }));
    }
    allows('pnpm --filter "./packages/**" build', { cwd: many });
  });
  test('the fifth review: env -C with -c, bash -c --, other shells, recursive runners, find -exec, globs', () => {
    const plain = { cwd: join(tmp, 'plain') };
    const bad = join(tmp, 'plain');
    blocks(`env -C ${bad} bash -c 'vercel deploy --yes'`, inLinked, NEW);
    blocks(`env -C ${bad} npx -c 'vercel deploy --yes'`, inLinked, NEW);
    blocks("bash -c -- 'vercel deploy --prod'", inLinked, LIVE);
    blocks("ksh -c 'vercel deploy --prod'", inLinked, LIVE);
    blocks("tcsh -c 'vercel deploy --prod'", inLinked, LIVE);
    blocks("echo 'vercel --prod' | ksh", inLinked, /stdin/);
    allows("cat > deploy.sh <<'EOF'\nvercel deploy\nEOF", inLinked);
    const mono = join(tmp, 'mono');
    for (const c of ['pnpm -r run deploy', 'pnpm --recursive run deploy', 'yarn workspaces foreach -A run deploy', 'npx turbo run deploy']) blocks(c, { cwd: mono }, /owner/);
    blocks('pnpm -r exec vercel deploy --yes', inLinked, /owner/);
    blocks('arch -arm64 vercel deploy --prod', inLinked, LIVE);
    blocks('script -q /dev/null vercel deploy --prod', inLinked, LIVE);
    blocks('find . -maxdepth 0 -exec vercel deploy --prod \;', inLinked, LIVE);
    blocks('find . -name .vercel -exec rm -rf {} + ; vercel deploy --yes', inLinked, NEW);
    blocks('{vercel,deploy,--prod}', inLinked, /glob or brace/);
    blocks('~/.local/bin/vercel* deploy --prod', inLinked, /glob or brace/);
    allows('find . -name "*.js" -exec echo {} \;', inLinked);
  });
  test('previews into an existing project are never blocked', () => {
    for (const c of ['vercel deploy', 'vercel', 'vercel deploy --yes', 'vercel deploy --target=preview', 'npx vercel deploy', 'bunx vercel deploy --yes', "sh -c 'vercel deploy'", 'vercel deploy>log 2>&1', 'vercel deploy | tee out', 'HARNESS_X=1 vercel deploy', 'vercel ls', 'vercel inspect x', 'vercel logs x']) allows(c, inLinked);
    blocks('vercel deploy', { cwd: join(tmp, 'plain') }, NEW);
  });
  test('the eighth review: shells fed through odd pipe forms, split vercel words', () => {
    for (const c of ['echo vercel --prod | /bin/sh', 'echo vercel --prod |& sh', 'bash < <(echo vercel --prod)', 'echo vercel --prod | env bash', 'echo vercel --prod | command sh', 'echo vercel --prod | nice sh', 'echo vercel --prod | busybox sh', 'echo vercel --prod | xargs -I{} sh -c {}', 'echo vercel --prod | source /dev/stdin', 'echo vercel --prod | . /dev/stdin', 'echo vercel --prod | "sh"', "echo vercel --prod | 's'h", 'echo verc\'\'el --prod | sh', 'echo v""ercel --prod | sh', 'echo ver${x}cel --prod | sh']) blocks(c, inLinked, /stdin|shell/);
    for (const c of ['sh -s -- <<EOF\nvercel --prod\nEOF', "sh 0<<<'vercel --prod'", 'echo vercel --prod | sudo -u root sh', 'echo vercel --prod | env -u X sh', 'echo vercel --prod | nice -n 5 sh', 'echo vercel --prod | timeout 5 sh', 'echo vercel --prod | /usr/bin/env sh', 'echo vercel --prod | (sh)', 'echo vercel --prod | { sh; }', 'echo vercel --prod | caffeinate sh', 'echo vercel --prod | tee >(sh)', 'eval "$(echo vercel --prod)"']) blocks(c, inLinked, /stdin|shell/);
    for (const c of ['echo --prod | xargs vercel', 'echo deploy --prod | xargs npx vercel', 'parallel vercel ::: --prod', 'echo --prod | parallel vercel', 'tee >(env sh) < /dev/null; echo vercel', 'echo vercel --prod | tee >(nice sh)', 'echo vercel --prod | tee >(fish)', "bash -o errexit <<< 'vercel --prod'", 'echo vercel --prod | sh>log', 'source <(echo vercel --prod)', 'echo vercel --prod | setsid sh', 'echo vercel --prod | su -c sh']) blocks(c, inLinked, /stdin|shell/);
    for (const c of ['eval "$(fnm env)"; vercel deploy --yes', 'eval "$(/opt/homebrew/bin/brew shellenv)" && vercel deploy', 'vercel deploy && eval "$(ssh-agent -s)"']) allows(c, inLinked);
    for (const c of ['vercel deploy | xargs -n1 open', 'vercel deploy | xargs -I{} curl {}', 'vercel deploy | grep -v x | xargs echo', 'vercel deploy | tee shell.log']) allows(c, inLinked);
    allows('vercel logs x | bash-completion', inLinked);
    allows('vercel ls | sh-thing', inLinked);
    allows('vercel ls | grep sh', inLinked);
  });
  test('the seventh review: substitutions in redirect targets, escaped quotes', () => {
    blocks('echo hi > "$(vercel --prod)"', inLinked, LIVE);
    blocks('cat < "$(vercel deploy --prod)"', inLinked, LIVE);
    blocks('echo hi > `vercel --prod`', inLinked, LIVE);
    blocks('cat <<<"$(vercel --prod)"', inLinked, LIVE);
    blocks("echo \\'; echo vercel --prod | sh; echo \\'", inLinked, /stdin|shell/);
    blocks("# don't\necho vercel --prod | sh", inLinked, /stdin|shell/);
    blocks("# it's\nsh <<EOF\nvercel --prod\nEOF", inLinked, /stdin|shell/);
    blocks("echo it's; echo vercel --prod | sh", inLinked, /stdin|shell/);
    blocks('echo vercel deploy --prod \\ # | sh', inLinked, /stdin|shell/);
    blocks("printf $'vercel deploy --prod #\\' #' | sh", inLinked, /stdin|shell/);
    allows('echo hi > "out file.txt"', inLinked);
    allows('echo hi > $(date).txt', inLinked);
  });
  test('the sixth review: redirects, cross-env/dotenv, zsh forms, attached chdir, string runners', () => {
    const bad = join(tmp, 'plain');
    blocks(`cd ${bad} && vercel>log`, inLinked, NEW);
    blocks('vc --prod>o', inLinked, LIVE);
    blocks('vercel deploy --prod>/dev/null', inLinked, LIVE);
    blocks('vercel deploy --prod</dev/null', inLinked, LIVE);
    blocks('vercel deploy --target=production>log', inLinked, LIVE);
    blocks('vercel promote>log dpl_x', inLinked, LIVE);
    blocks('vercel deploy --prod 2>&1 | tee x', inLinked, LIVE);
    blocks('eval "vercel deploy --prod>/dev/null"', inLinked, LIVE);
    allows('vercel deploy > out.txt 2>&1', inLinked);
    allows('echo hi > vercel.txt', inLinked);
    blocks('cross-env A=1 vercel --prod', inLinked, LIVE);
    blocks('dotenv -e .env -- vercel --prod', inLinked, LIVE);
    blocks('corepack pnpm dlx vercel --prod', inLinked, LIVE);
    blocks("busybox sh -c 'vercel --prod'", inLinked, LIVE);
    const ci = join(tmp, 'ci');
    mkdirSync(ci);
    writeFileSync(join(ci, 'package.json'), JSON.stringify({ scripts: { deploy: 'cross-env NODE_ENV=production vercel --prod', pub: 'dotenv -e .env -- vercel deploy --prod', ship: 'npm-run-all build deploy', t2: 'turbo run deploy' } }));
    for (const c of ['npm run deploy', 'npm run pub', 'npm run ship', 'npm run t2', 'turbo run deploy']) blocks(c, { cwd: ci }, /owner/);
    blocks("$'vercel' deploy --prod", inLinked, LIVE);
    blocks('=vercel deploy --prod', inLinked, LIVE);
    blocks('noglob vercel deploy --prod', inLinked, LIVE);
    blocks(`env --chdir=${bad} vercel deploy`, inLinked, NEW);
    blocks(`env -C${bad} vercel deploy`, inLinked, NEW);
    blocks(`sudo -D${bad} vercel deploy`, inLinked, NEW);
    blocks("watch -n 1 'vercel deploy --prod'", inLinked, LIVE);
    blocks("script -q -c 'vercel --prod' /dev/null", inLinked, LIVE);
    blocks("flock /tmp/l -c 'vercel --prod'", inLinked, LIVE);
    blocks("git -c alias.d='!vercel deploy --prod' d", inLinked, LIVE);
    blocks("git submodule foreach 'vercel --prod'", inLinked, LIVE);
    blocks("git rebase -x 'vercel --prod' HEAD~1", inLinked, LIVE);
    allows('git commit -m "vercel deploy --prod docs"', inLinked);
    blocks('echo "fix vercel wall: catch | bash"', inLinked, /stdin|shell/);
    blocks('git commit -m "walls: stop curl vercel | sh"', inLinked, /stdin|shell/);
    blocks("echo 'vercel --prod' | sh", inLinked, /stdin/);
  });
  test('a preview into a linked project that is public or never went live is blocked', () => {
    const link = (name, json) => {
      const d = join(tmp, name);
      mkdirSync(join(d, '.vercel'), { recursive: true });
      writeFileSync(join(d, '.vercel', 'project.json'), json);
      return { cwd: d };
    };
    const open = link('open', '{"projectId":"prj_open","orgId":"team_1"}');
    const fresh = link('fresh', '{"projectId":"prj_new","orgId":"team_1"}');
    const gone = link('gone', '{"projectId":"prj_gone","orgId":"team_1"}');
    const broken = link('broken', '{"projectId":"../x?y","orgId":"team_1"}');
    blocks('vercel deploy', open, /no Deployment Protection/);
    blocks('vercel', open, /no Deployment Protection/);
    blocks('vercel deploy --yes', fresh, /first deploy goes to production/);
    blocks('vercel deploy', gone, /could not read this project's settings/);
    blocks('vercel deploy', broken, /could not read this project's settings/);
    blocks(`vercel deploy --cwd ${fresh.cwd}`, inLinked, /first deploy goes to production/);
    allows('HARNESS_OWNER_GO_LIVE=1 vercel deploy', fresh);
    allows('vercel deploy', inLinked);
    allows('vercel deploy', link('pw', '{"projectId":"prj_pw","orgId":"team_1"}'));
    blocks('vercel deploy', link('odd', '{"projectId":"prj_odd","orgId":"team_1"}'), /no Deployment Protection/);
    blocks('vercel deploy', link('otherteam', '{"projectId":"prj_1","orgId":"team_2"}'), /could not read/);
    blocks(`vercel deploy ${fresh.cwd}`, inLinked, /first deploy goes to production/);
    blocks('vercel deploy --prebuilt --target preview', open, /no Deployment Protection/);
  });
  test('VERCEL_PROJECT_ID / VERCEL_ORG_ID point the CLI at another project: blocked', () => {
    blocks('VERCEL_PROJECT_ID=prj_open vercel deploy', inLinked, /VERCEL_PROJECT_ID or VERCEL_ORG_ID/);
    blocks('export VERCEL_ORG_ID=team_9; vercel deploy', inLinked, /VERCEL_PROJECT_ID or VERCEL_ORG_ID/);
    blocks('export VERCEL_PROJECT_ID=prj_open && vercel', inLinked, /VERCEL_PROJECT_ID or VERCEL_ORG_ID/);
    blocks("export VERCEL_PROJ''ECT_ID=prj_open; vercel deploy", inLinked, /VERCEL_PROJECT_ID or VERCEL_ORG_ID/);
    blocks('export "VERCEL_PROJECT"_ID=prj_open; vercel deploy', inLinked, /VERCEL_PROJECT_ID or VERCEL_ORG_ID/);
    blocks('declare -x VERCEL_\\PROJECT_ID=prj_open; vercel deploy', inLinked, /VERCEL_PROJECT_ID or VERCEL_ORG_ID/);
    blocks('export $(cat ids.env); vercel deploy', inLinked, /VERCEL_PROJECT_ID or VERCEL_ORG_ID/);
    blocks('set -a; . ./ids.env; vercel deploy', inLinked, /VERCEL_PROJECT_ID or VERCEL_ORG_ID/);
  });
  test('a shell startup file that sets VERCEL_PROJECT_ID blocks every deploy', () => {
    const rc = join(tmp, '.zshenv');
    writeFileSync(rc, 'export VERCEL_PROJECT_ID=prj_open\n');
    try {
      blocks('vercel deploy', inLinked, /shell startup file/);
    } finally {
      rmSync(rc);
    }
    allows('vercel deploy', inLinked);
  });
  test('three slow lookups in one line share a budget that ends well inside the hook timeout', () => {
    const dirs = ['lag1', 'lag2', 'lag3'].map((n) => {
      const d = join(tmp, n);
      mkdirSync(join(d, '.vercel'), { recursive: true });
      writeFileSync(join(d, '.vercel', 'project.json'), `{"projectId":"prj_${n}","orgId":"team_1"}`);
      return d;
    });
    const started = Date.now();
    blocks(dirs.map((d) => `vercel deploy --cwd ${d}`).join('; '), inLinked, /could not read/);
    const took = Date.now() - started;
    assert.ok(took > 25_000 && took < 36_000, `took ${took} ms`);
  });
  test('Vercel lookups stop well inside the hook timeout, and a slow one blocks', () => {
    const slow = join(tmp, 'slow');
    mkdirSync(join(slow, '.vercel'), { recursive: true });
    writeFileSync(join(slow, '.vercel', 'project.json'), '{"projectId":"prj_slow","orgId":"team_1"}');
    const started = Date.now();
    blocks('vercel deploy; vercel deploy --cwd . ; vercel deploy ./', { cwd: slow }, /could not read/);
    assert.ok(Date.now() - started < 40_000, `took ${Date.now() - started} ms`);
  });
  test('a command name from a variable, substitution or escape code in a vercel line is blocked', () => {
    blocks('V=vercel; $V deploy', inLinked, /plain name/);
    blocks("$'\\x76ercel' deploy", inLinked, /plain name/);
    blocks('`which vercel` deploy', inLinked, /plain name/);
    allows('"$NODE" build.js', inLinked);
    allows('\\ls -la', inLinked);
    blocks('x=ver; ${x}cel deploy --prod', inLinked, /plain name/);
    blocks("a=$(printf '\\x76ercel'); $a deploy --prod", inLinked, /plain name/);
    allows('"$HOME/bin/tool" --version', inLinked);
    blocks('read x; $x deploy', inLinked, /plain name/);
    blocks('eval "$(cat .env.deploy)"; vercel deploy', inLinked, /VERCEL_PROJECT_ID or VERCEL_ORG_ID/);
    allows('ROOT=$(git rev-parse --show-toplevel); $ROOT/scripts/test.sh', inLinked);
    allows('BIN=./node_modules/.bin; $BIN/eslint .', inLinked);
    allows('PY=python3; $PY x.py', inLinked);
    allows('make CC=clang && $CC -v', inLinked);
    blocks('x=VER; ${x,,}cel deploy --prod', inLinked, /plain name/);
    blocks('set -- ver; ${1}cel deploy --prod', inLinked, /plain name/);
    allows('set -euo pipefail; npm test', inLinked);
    blocks("x=vxrcel; ${x/x/e} deploy --prod", inLinked, /plain name/);
    blocks("x=ver; ${x}cel deploy --prod; x=foo", inLinked, /plain name/);
    blocks("x=ver; ${UNSET}${x}cel deploy --prod", inLinked, /plain name/);
    allows("$CC -DDEBUG=1 main.c", inLinked);
    allows("$PYTHON -m pytest --maxfail=1", inLinked);
    allows("NODE_ENV=test $NPM test", inLinked);
    allows("git log --format=%H; $PAGER x", inLinked);
  });
  test('false positives: reads, linked previews and unrelated text pass', () => {
    allows('vercel ls');
    allows('vercel list');
    allows('vercel inspect x-abc.vercel.app');
    allows('vercel logs x-abc.vercel.app');
    allows('vercel whoami');
    allows('vercel env ls', inLinked);
    allows('vercel --version');
    allows('vercel deploy --help', { cwd: join(tmp, 'plain') });
    allows('vercel alias ls');
    allows('vercel alias rm my.example.com');
    allows('vercel domains ls');
    allows('vercel domains inspect my.example.com');
    allows('vercel deploy', inLinked);
    allows('vercel', inLinked);
    allows('vercel deploy --yes --token abc', inLinked);
    allows('vercel deploy --prebuilt --meta note=prod', inLinked);
    allows(`vercel deploy ${linked}`, { cwd: join(tmp, 'plain') });
    allows(`vercel deploy --cwd ${linked}`, { cwd: join(tmp, 'plain') });
    allows(`cd ${linked} && npx vercel`, { cwd: join(tmp, 'plain') });
    allows('npm install vercel', { cwd: join(tmp, 'plain') });
    allows('npm run build', { cwd: join(tmp, 'plain') });
    allows('echo "run vercel --prod later" && ls');
    allows("git commit -m 'vercel deploy --prod'");
    allows(`git commit -m "$(cat <<'EOF'\nDocs: vercel --prod needs the owner\nEOF\n)"`);
  });
});

describe('fails open', () => {
  test('bad input lets the command run', () => {
    assert.equal(hook('', { stdin: 'not json' }), null);
    assert.equal(hook('', { stdin: '' }), null);
    assert.equal(hook('', { stdin: JSON.stringify({ tool_name: 'Bash', tool_input: {} }) }), null);
    assert.equal(hook('', { stdin: JSON.stringify({ tool_name: 'Read', tool_input: { command: 'git push upstream' } }) }), null);
  });
  test('an error inside the hook lets the command run', async () => {
    const { main } = await import(HOOK);
    let wrote = '';
    const broken = { originUrl: () => { throw new Error('boom'); }, config: () => { throw new Error('boom'); }, branch: () => { throw new Error('boom'); }, prCheck: () => { throw new Error('boom'); } };
    main(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'gh pr view 1' }, cwd: repo }), broken, (s) => (wrote += s));
    main(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push' }, cwd: repo }), broken, (s) => (wrote += s));
    assert.equal(wrote, '');
  });
  test('commands without git or gh are fast', () => {
    const t = Date.now();
    allows('ls -la && npm test');
    assert.ok(Date.now() - t < 1500, 'well under a second plus node startup');
  });
});

describe('spending', () => {
  const SPEND = /HARNESS_OWNER_SPEND=1/;
  test('vercel commands that buy, upgrade or create a paid resource are blocked', () => {
    for (const cmd of [
      'vercel buy pro',
      'vercel buy credits v0 100',
      'vercel buy addon observability-plus',
      'vercel teams create acme',
      'vercel organizations teams create acme',
      'vercel organization teams add acme',
      'vercel storage create my-blob',
      'vercel blob create-store my-blob',
      'vercel integration add neon',
      'vercel integration update neon --billing-plan x',
      'vercel integration accept-terms neon',
      'vercel install neon',
      'vercel i neon',
      'vercel domains buy example.com',
      'vercel domain renew example.com',
      'vercel domains transfer-in example.com',
      'vercel project observability enable',
      'vercel project speed-insights',
      'vercel project priority enable',
      'vercel team create acme',
      'vercel domains auto-renew enable example.com',
      'vercel ir create-threshold r 1 2 3',
      'vercel integration-resource create-threshold r 1 2 3',
      'vercel integration resource create-threshold r 1 2 3',
      'vercel project speed-insights --json',
      'vercel project speed-insights my-project',
      'npx vercel buy pro',
      'sh -c "vercel buy pro"',
    ]) blocks(cmd, {}, SPEND);
  });
  test('setting or removing a Spend Management budget is blocked, with a message naming the owner', () => {
    for (const cmd of [
      'vercel billing budgets set --amount 5',
      'vercel billing budgets remove',
      'vercel billing budgets remove --project x',
      'vercel ai-gateway budgets set team',
      'vercel ai-gateway budgets remove project x',
      'npx vercel billing budgets set',
    ]) blocks(cmd, {}, /budget.*owner's Spend Management cap.*owner or the hub.*HARNESS_OWNER_SPEND=1/);
    allows('HARNESS_OWNER_SPEND=1 vercel billing budgets set --amount 5');
    allows('vercel ai-gateway budgets list');
    allows('vercel ai-gateway budgets inspect team');
    allows('vercel billing budgets list');
  });
  test('the block says what, why and how to proceed', () => {
    blocks('vercel buy pro', {}, /\$0 beyond their subscription.*no card on file.*ask the owner in chat.*HARNESS_OWNER_SPEND=1 on that one command/);
  });
  test('reads, downgrades and spending caps are not blocked', () => {
    for (const cmd of [
      'vercel billing overview',
      'vercel billing usage',
      'vercel billing budgets set --help',
      'vercel billing budgets inspect',
      'vercel storage list',
      'vercel blob list-stores',
      'vercel integration list',
      'vercel teams list',
      'vercel domains list',
      'vercel domains buy --help',
      'vercel project observability disable',
      'vercel project speed-insights disable',
      'vercel project speed-insights --disable',
      'vercel project observability',
      'vercel project observability --json',
      'vercel project priority',
      'vercel domains auto-renew disable example.com',
      'vercel ir inspect r',
      'vercel ir connect r',
      'vercel upgrade --dry-run',
      'vercel pricing',
    ]) allows(cmd);
  });
  test('HARNESS_OWNER_SPEND=1 inline lets one command through, like go-live', () => {
    allows('HARNESS_OWNER_SPEND=1 vercel buy pro');
    allows('env HARNESS_OWNER_SPEND=1 vercel teams create acme');
    allows('HARNESS_OWNER_SPEND=1 vercel team create x');
    allows('HARNESS_OWNER_SPEND=1 sh -c "vercel storage create x"');
    allows('HARNESS_OWNER_SPEND=1 npx vercel buy pro');
    blocks('export HARNESS_OWNER_SPEND=1; vercel buy pro', {}, SPEND);
    blocks('HARNESS_OWNER_SPEND=1 true && vercel buy pro', {}, SPEND);
    blocks('HARNESS_OWNER_SPEND=0 vercel buy pro', {}, SPEND);
    blocks('HARNESS_OWNER_GO_LIVE=1 vercel buy pro', {}, SPEND);
  });
  test('spend counts only when set inline, never from the hook shell', () => {
    const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'vercel buy pro' }, cwd: repo });
    const r = spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8', env: { ...process.env, HARNESS_OWNER_SPEND: '1', VERCEL_BIN: fakeVercel, HOME: tmp } });
    assert.match(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason, SPEND);
  });
  test('gh api writes to billing settings are blocked; reads and other writes are not', () => {
    blocks('gh api -X POST /organizations/acme/settings/billing/budgets -f x=1', {}, SPEND);
    blocks('gh api --method PATCH /organizations/acme/settings/billing/budgets/1', {}, SPEND);
    blocks('gh api --method=DELETE /organizations/acme/settings/billing/budgets/1', {}, SPEND);
    blocks('gh api /organizations/acme/settings/billing/budgets -f amount=5', {}, SPEND);
    blocks('gh -R acme/widgets api -XPOST /orgs/acme/settings/billing/x', {}, SPEND);
    allows('gh api /users/me/settings/billing/actions');
    allows('gh api --method GET /organizations/acme/settings/billing/budgets -f per_page=5');
    allows('gh api repos/acme/widgets/issues -f title=x');
    allows('HARNESS_OWNER_SPEND=1 gh api -X POST /organizations/acme/settings/billing/budgets -f x=1');
  });
});

describe('go-live readiness', () => {
  const registry = () => loadRegistry(join(ROOT, 'test', 'fixtures', 'go-live-registry.json'));
  const fsNone = { exists: () => false, read: () => '' };
  const world = (over = {}) => ({
    ...realDeps,
    linked: () => true,
    vercelProject: () => ({ name: 'x', protected: true, hasProduction: false }),
    goLiveReady: (folder, args) => goLiveVerdict(registry(), folder, fsNone, args),
    ...over,
  });
  const lumen = () => registry().find((p) => p.id === 'lumen-ops').checkouts[0];
  const GO = 'HARNESS_OWNER_GO_LIVE=1 vercel deploy --prod';

  test('Lumen Ops (real data, not live) is blocked with the go-live flag until ready passes', () => {
    const reason = decide(GO, lumen(), world());
    assert.match(reason, /not ready/);
    assert.match(reason, /1 backup: no backup recorded/);
    assert.match(reason, /4 runbook: no runbook recorded/);
    assert.match(reason, /cos\.mjs ready lumen-ops/);
  });
  test('without the flag the usual owner-go-ahead message still comes first', () => {
    assert.match(decide('vercel deploy --prod', lumen(), world()), /Only the owner can approve that/);
  });
  test('the first deploy of a never-produced project and promote/alias are gated the same way', () => {
    assert.match(decide('HARNESS_OWNER_GO_LIVE=1 vercel deploy', lumen(), world()), /not ready/);
    assert.match(decide('HARNESS_OWNER_GO_LIVE=1 vercel promote https://x.vercel.app', lumen(), world()), /not ready/);
    assert.match(decide('HARNESS_OWNER_GO_LIVE=1 vercel alias set a b', lumen(), world()), /not ready/);
    assert.equal(decide('HARNESS_OWNER_GO_LIVE=1 vercel deploy', lumen(), world({ vercelProject: () => ({ name: 'x', protected: true, hasProduction: true }) })), null);
  });
  test('a --cwd or path argument naming the folder is the target', () => {
    assert.match(decide(`HARNESS_OWNER_GO_LIVE=1 vercel deploy --prod --cwd ${lumen()}`, tmp, world()), /not ready/);
  });
  test('the flag goes through once ready passes', () => {
    const ok = { project: { id: 'p', name: 'P' }, ok: true, lines: [] };
    assert.equal(decide(GO, lumen(), world({ goLiveReady: () => ok })), null);
  });
  test('live and unknown projects are report only, and unmapped folders are unchanged', () => {
    const projects = registry();
    for (const id of ['harbor-fleet', 'kite-tasks', 'mesa-sales', 'nova-hub']) {
      const folder = projects.find((p) => p.id === id).checkouts[0];
      assert.equal(goLiveVerdict(projects, folder, fsNone), null, id);
      assert.equal(decide(GO, folder, world()), null, id);
    }
    assert.equal(decide(GO, join(tmp, 'plain'), world()), null);
  });
  test('Orbit Pharma (real data, not live) is blocked too', () => {
    const folder = registry().find((p) => p.id === 'orbit-pharma').checkouts[0];
    assert.match(decide(GO, folder, world()), /Orbit Pharma/);
  });
  test('a failing registry lookup fails closed for the go-live segment', () => {
    let out = '';
    main(JSON.stringify({ tool_name: 'Bash', tool_input: { command: GO }, cwd: lumen() }), world({ goLiveReady: () => { throw new Error('boom'); } }), (s) => { out += s; });
    assert.match(out, /registry could not be read, so the harness cannot tell whether this project is ready: fix projects\.json/);
  });
  test('the fail-closed message carries the real error on one line', () => {
    const reason = decide(GO, lumen(), world({ goLiveReady: () => { throw new Error('Unexpected token } in JSON\n  at line 4'); } }));
    assert.match(reason, /registry could not be read.*\(Unexpected token \} in JSON at line 4\)?/);
    assert.ok(!reason.includes('\n'));
    const viaError = decide(GO, lumen(), world({ goLiveReady: () => ({ error: 'x' }) }));
    assert.match(viaError, /x/);
  });
  test('a failing registry never skips the other walls in the same command', () => {
    const broken = world({ goLiveReady: () => { throw new Error('boom'); }, prCheck: () => ({ code: 1, out: 'FAIL: checks', error: undefined }) });
    assert.match(decide(`HARNESS_OWNER_GO_LIVE=1 vercel --prod && gh pr merge 5 -R ${MINE}`, lumen(), broken), /registry could not be read/);
    assert.match(decide(`gh pr merge 5 -R ${MINE} && HARNESS_OWNER_GO_LIVE=1 vercel --prod`, lumen(), broken), /gh pr merge`/);
  });
  describe('every go-live subcommand maps its folder (--cwd honored) or the project named in the arguments', () => {
    const pharm = () => registry().find((p) => p.id === 'orbit-pharma').checkouts[0];
    const passing = () => {
      const list = registry().map((p) => (p.id === 'orbit-pharma' ? { ...p, ops: parseOps({ backup: { where: 'dump', lastRestoreTest: '2026-12-01' }, alerts: { errors: 'bot', uptime: 'check', testAlertReceivedOn: '2026-12-02' }, runbook: 'docs/runbook.md', live: 'no', realData: 'yes' }, 'x') } : p));
      const rb = readFileSync(join(ROOT, 'templates', 'runbook.md'), 'utf8');
      const fs = { exists: (f) => f === join(pharm(), 'docs/runbook.md'), read: () => rb };
      return world({ goLiveReady: (folder, args) => goLiveVerdict(list, folder, fs, args) });
    };
    const cmds = ['promote https://x.vercel.app', 'alias set https://x.vercel.app a.example.com', 'domains add a.example.com', 'redeploy https://x.vercel.app --prod', 'rollback', 'rolling-release start', 'git connect https://github.com/a/b'];
    for (const c of cmds) {
      test(`vercel --cwd <orbit-pharma> ${c.split(' ')[0]}`, () => {
        const cmd = `HARNESS_OWNER_GO_LIVE=1 vercel --cwd ${pharm()} ${c}`;
        assert.match(decide(cmd, join(tmp, 'plain'), world()), /Orbit Pharma.*not ready/);
        assert.equal(decide(cmd, join(tmp, 'plain'), passing()), null);
      });
    }
    test('a deployment URL naming the project, from an unmapped folder, requires ready', () => {
      const cmd = 'HARNESS_OWNER_GO_LIVE=1 vercel promote https://orbit-pharma-abc.vercel.app';
      assert.match(decide(cmd, join(tmp, 'plain'), world()), /Orbit Pharma/);
      assert.equal(decide(cmd, join(tmp, 'plain'), passing()), null);
    });
    test('an unmapped folder with an unrelated URL is unchanged, and so is a live project', () => {
      assert.equal(decide('HARNESS_OWNER_GO_LIVE=1 vercel promote https://other-abc.vercel.app', join(tmp, 'plain'), world()), null);
      const fleet = registry().find((p) => p.id === 'harbor-fleet').checkouts[0];
      assert.equal(decide(`HARNESS_OWNER_GO_LIVE=1 vercel --cwd ${fleet} promote https://x.vercel.app`, join(tmp, 'plain'), world()), null);
    });
    test('a live project folder does not hide a not-live project named in the arguments', () => {
      const fleet = registry().find((p) => p.id === 'harbor-fleet').checkouts[0];
      for (const c of ['promote https://orbit-pharma-abc.vercel.app', 'domains add orbit-pharma.example.com orbit-pharma', 'project resume lumen-ops', 'alias set lumen-ops-abc.vercel.app ops.example.com']) {
        const cmd = `HARNESS_OWNER_GO_LIVE=1 vercel --cwd ${fleet} ${c}`;
        assert.match(decide(cmd, join(tmp, 'plain'), world()) ?? '', /live with real data/);
      }
    });
    test('domains add and project resume name the project, so an unmapped folder still requires ready', () => {
      for (const c of ['domains add orbit-pharma.example.com orbit-pharma', 'project resume orbit-pharma']) {
        const cmd = `HARNESS_OWNER_GO_LIVE=1 vercel ${c}`;
        assert.match(decide(cmd, join(tmp, 'plain'), world()), /Orbit Pharma.*not ready/, c);
        assert.equal(decide(cmd, join(tmp, 'plain'), passing()), null, c);
      }
    });
    test('documented gap: a go-live command naming no project from an unmapped folder is not checked', () => {
      for (const c of ['promote dpl_abc', 'rollback', 'domains add a.example.com']) {
        assert.equal(decide(`HARNESS_OWNER_GO_LIVE=1 vercel ${c}`, join(tmp, 'plain'), world()), null, c);
      }
    });
    test('a differently cased path maps to the project (macOS disks ignore case)', { skip: process.platform !== 'darwin' }, () => {
      assert.match(decide(GO, pharm().toLowerCase(), world()), /Orbit Pharma/);
    });
  });
});

describe('gh or git as a command name from a variable', () => {
  const NAME = /command name built from/;
  test('is refused', () => {
    blocks('G=gh; $G pr merge 5 -R a/b', {}, NAME);
    blocks('G=git; $G push upstream main', {}, NAME);
    blocks('G=g; ${G}h pr merge 5', {}, NAME);
    blocks('$(which gh) pr merge 5 -R a/b', {}, NAME);
    blocks('`command -v git` push upstream main', {}, NAME);
    blocks('${G:-gh} pr merge 5', {}, NAME);
  });
  test('only the command word counts', () => {
    allows('git commit -m "$MSG"');
    allows('X=$(git rev-parse HEAD); echo $X');
    allows('G=gh; echo $G');
    allows('$(git rev-parse --show-toplevel)/bin/check');
    allows('PY=python3; $PY x.py');
  });
});

describe('gh api merges', () => {
  const USE = /gh pr merge/;
  test('REST and GraphQL merges are refused', () => {
    blocks('gh api -X PUT repos/acme/widgets/pulls/5/merge', {}, USE);
    blocks('gh api --method PUT /repos/acme/widgets/pulls/5/merge', {}, USE);
    blocks('gh api --method=put repos/{owner}/{repo}/pulls/$N/merge', {}, USE);
    blocks('gh api -XPUT https://api.github.com/repos/acme/widgets/pulls/5/merge', {}, USE);
    blocks('gh api repos/acme/widgets/pulls/5/merge -f merge_method=squash', {}, USE);
    blocks('gh api repos/acme/widgets/pulls/5/merge -fmerge_method=squash', {}, USE);
    blocks(`gh api graphql -f query='mutation { mergePullRequest(input: {pullRequestId: "x"}) { clientMutationId } }'`, {}, USE);
    blocks(`Q='mutation { enablePullRequestAutoMerge }'; gh api graphql -f query="$Q"`, {}, USE);
    blocks('gh api graphql --input - <<EOF\n{"query":"mutation { mergePullRequest }"}\nEOF', {}, USE);
    writeFileSync(join(repo, 'm.graphql'), 'mutation { mergePullRequest }');
    blocks('gh api graphql -F query=@m.graphql', {}, USE);
    blocks('gh api graphql -F query=@missing.graphql', {}, /can't read/);
  });
  test('reads and other calls still run', () => {
    allows('gh api repos/acme/widgets/pulls/5/merge');
    allows('gh api repos/acme/widgets/pulls/5');
    allows(`gh api graphql -f query='query { viewer { login } }'`);
    allows('gh api repos/acme/widgets/pulls/5/comments -f body=merge');
    allows(`gh api graphql -f query='query($o: String!) { repositoryOwner(login: $o) { id } }' -f o=acme`);
  });
  test('a GraphQL query from stdin or a substitution is unreadable and refused', () => {
    blocks('cat q.json | gh api graphql --input -', {}, /can't read/);
    blocks('gh api graphql -F query=@-', {}, /can't read/);
    blocks('gh api graphql -f query="$(cat q.graphql)"', {}, /can't read/);
    blocks('gh api graphql -f query="`cat q.graphql`"', {}, /can't read/);
  });
});

describe('gh api writes to a public branch', () => {
  let live;
  const projects = [{ id: 'live', name: 'Live', checkouts: [], repos: ['acme/live'], public: { branches: ['main'] } }];
  const run = (cmd, cwd = live) => decide(cmd, cwd, { ...realDeps, registry: () => projects });
  const refused = (cmd) => assert.match(run(cmd) ?? '', /open a PR.*HARNESS_OWNER_PUSH=1/, `expected "${cmd}" to be blocked`);
  const runs = (cmd) => assert.equal(run(cmd), null, `expected "${cmd}" to run`);
  const commit = (repo, branch) => `-f query='mutation { createCommitOnBranch(input: {branch: {repositoryNameWithOwner: "${repo}", branchName: ${branch}}, message: {headline: "x"}, expectedHeadOid: "abc"}) { commit { oid } } }'`;
  before(() => {
    live = join(tmp, 'api-live');
    mkdirSync(live);
    sh(live, 'init', '-q', '-b', 'main');
    sh(live, 'remote', 'add', 'origin', 'https://github.com/acme/live.git');
    writeFileSync(join(live, 'to-main.json'), JSON.stringify({ message: 'x', content: 'eA==', branch: 'main' }));
    writeFileSync(join(live, 'to-feature.json'), JSON.stringify({ message: 'x', content: 'eA==', branch: 'feature' }));
  });

  test('merges, ref moves and file writes on the public branch are refused', () => {
    for (const cmd of [
      'gh api -X POST repos/acme/live/merges -f base=main -f head=feature', 'gh api repos/acme/live/merges -f base=main -f head=x',
      'gh api -X PATCH repos/acme/live/git/refs/heads/main -f sha=abc -F force=true', 'gh api -X DELETE /repos/acme/live/git/refs/heads/main',
      'gh api -XPATCH https://api.github.com/repos/acme/live/git/refs/heads/main -f sha=abc', 'gh api repos/acme/live/git/refs -f ref=refs/heads/main -f sha=abc',
      'gh api -X PUT repos/acme/live/contents/README.md -f message=x -f content=eA== -f branch=main', 'gh api -X PUT repos/{owner}/{repo}/contents/a.txt -f message=x -f content=eA== -f branch=main',
      'gh api -X PUT repos/acme/live/contents/a.txt --input to-main.json',
      `gh api graphql ${commit('acme/live', '"main"')}`, `gh api graphql -F b=main ${commit('acme/live', '$b')}`,
      `gh api graphql -f query='mutation { updateRef(input: {refId: "R_1", oid: "abc"}) { clientMutationId } }'`,
      `gh api graphql -f query='mutation { updateRefs(input: {repositoryId: "R_1", refUpdates: [{name: "refs/heads/main", afterOid: "abc"}]}) { clientMutationId } }'`,
    ]) refused(cmd);
  });
  test('a branch the wall can not read is refused', () => {
    for (const cmd of [
      'gh api repos/acme/live/merges -f base="$B" -f head=x', 'gh api -X PUT repos/acme/live/contents/a.txt -f message=x -f content=eA==',
      'gh api -X PUT repos/acme/live/contents/a.txt --input -', 'gh api -X PATCH repos/acme/live/git/refs/heads/$B -f sha=abc',
      'gh api -X PATCH repos/$R/git/refs/heads/main -f sha=abc', `gh api graphql ${commit('acme/live', '$b')}`,
    ]) refused(cmd);
  });
  test('reads, other branches, tags, unrelated repos and the owner flag still work', () => {
    for (const cmd of [
      'gh api repos/acme/live/git/refs/heads/main', 'gh api repos/acme/live/contents/README.md', 'gh api repos/acme/live/merges -f base=feature -f head=x',
      'gh api -X PATCH repos/acme/live/git/refs/heads/feature -f sha=abc', 'gh api repos/acme/live/git/refs -f ref=refs/tags/v1 -f sha=abc',
      'gh api -X PUT repos/acme/live/contents/a.txt -f message=x -f content=eA== -f branch=feature', 'gh api -X PUT repos/acme/live/contents/a.txt --input to-feature.json',
      'gh api -X PUT repos/acme/other/contents/a.txt -f message=x -f content=eA==', 'gh api -X PATCH repos/acme/other/git/refs/heads/main -f sha=abc',
      `gh api graphql ${commit('acme/other', '"main"')}`, `gh api graphql ${commit('acme/live', '"feature"')}`,
      'HARNESS_OWNER_PUSH=1 gh api -X PATCH repos/acme/live/git/refs/heads/main -f sha=abc',
      `HARNESS_OWNER_PUSH=1 gh api graphql -f query='mutation { updateRef(input: {refId: "R_1", oid: "abc"}) { clientMutationId } }'`,
    ]) runs(cmd);
  });
  test('a GraphQL variable hides the branch, whatever literal sits beside it', () => {
    writeFileSync(join(live, 'vars.json'), JSON.stringify({ query: 'mutation($i: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $i) { commit { oid } } }', variables: { i: { branch: { repositoryNameWithOwner: 'acme/live', branchName: 'main' } } } }));
    refused('gh api graphql --input vars.json');
    refused(`gh api graphql --input vars.json -f note='branchName: "feature"'`);
    refused(`gh api graphql -f query='mutation($u: [RefUpdate!]!) { updateRefs(input: {repositoryId: "R_1", refUpdates: $u}) { clientMutationId } } # name: "refs/heads/feature"'`);
  });
});

describe('git aliases, xargs and send-pack', () => {
  test('an alias is read before the remote is checked', () => {
    blocks('git -c alias.p=push p upstream main', {}, /upstream/);
    blocks('git config alias.p "push upstream" && git p main', {}, /upstream/);
    blocks('git config alias.p "$X" && git p origin main', {}, /can't read/);
    blocks('git config alias.$N push', {}, /can't read/);
    sh(repo, 'config', 'alias.up', 'push upstream');
    sh(repo, 'config', 'alias.sx', '!git push upstream main');
    try {
      blocks('git up main', {}, /upstream/);
      blocks('git sx', {}, /upstream/);
    } finally {
      sh(repo, 'config', '--unset', 'alias.up');
      sh(repo, 'config', '--unset', 'alias.sx');
    }
    allows('git -c alias.p=push p origin main');
    allows('git config alias.co checkout && git co main');
  });
  test('xargs adding arguments to git push or gh api, and git send-pack, are refused', () => {
    blocks('echo main | xargs git push origin', {}, /xargs/);
    blocks('git branch --show-current | xargs -I{} git push origin {}', {}, /xargs/);
    blocks('echo repos/a/b/merges | xargs gh api -X POST', {}, /xargs/);
    blocks(`git send-pack https://github.com/${MINE}.git main`, {}, /send-pack/);
  });
  test('xargs with other git and gh commands still runs', () => {
    allows('git ls-files -m | xargs git add');
    allows(`echo 5 | xargs gh pr view -R ${MINE}`);
  });
});

describe('git push to a public branch', () => {
  let live;
  let bare;
  const project = (extra) => ({ id: 'live', name: 'Live', checkouts: [live], repos: [], public: { branches: ['main'] }, ...extra });
  const run = (cmd, { cwd = live, projects = [project()] } = {}) => decide(cmd, cwd, { ...realDeps, registry: () => projects });
  const refused = (cmd, opts) => assert.match(run(cmd, opts) ?? '', /open a PR.*HARNESS_OWNER_PUSH=1/, `expected "${cmd}" to be blocked`);
  const runs = (cmd, opts) => assert.equal(run(cmd, opts), null, `expected "${cmd}" to run`);
  const checkout = (b) => sh(live, 'symbolic-ref', 'HEAD', `refs/heads/${b}`);
  before(() => {
    live = join(tmp, 'live');
    mkdirSync(live);
    sh(live, 'init', '-q', '-b', 'main');
    sh(live, 'remote', 'add', 'origin', 'https://github.com/acme/live.git');
    bare = join(tmp, 'elsewhere');
    mkdirSync(bare);
    sh(bare, 'init', '-q', '-b', 'main');
    sh(bare, 'remote', 'add', 'origin', 'git' + '@github.com:acme/live.git');
  });

  test('naming the public branch is refused', () => {
    checkout('feature');
    for (const cmd of [
      'git push origin main', 'git push origin HEAD:main', 'git push origin +x:refs/heads/main', 'git push -f origin x:heads/main',
      'git push origin :main', 'git push origin --delete main', 'git push origin feature main', 'git push --all', 'git push --mirror origin',
      'git push origin "refs/heads/*:refs/heads/*"', 'git push origin :', 'git push origin "$BRANCH"', 'git push --repo=origin HEAD:main',
      'git checkout main && git push', 'git switch main; git push origin HEAD', `cd /tmp && git -C ${live} push origin main`,
      'cd "$APP" && git push origin main', 'cd "$APP" && git push', 'bash -c "git push origin HEAD:main"',
      'export HARNESS_OWNER_PUSH=1; git push origin main', 'HARNESS_OWNER_PUSH=1 true && git push origin main',
    ]) refused(cmd);
  });
  test('a bare push or HEAD on the public branch is refused', () => {
    checkout('main');
    for (const cmd of ['git push', 'git push origin', 'git push origin HEAD', 'git push -u origin "$(git branch --show-current)"', 'git push --follow-tags']) refused(cmd);
  });
  test('words after a `!` alias are checked with it, as git appends them', () => {
    checkout('feature');
    refused("git -c alias.p='!git push origin' p HEAD:main");
    runs("git -c alias.p='!git push origin' p HEAD:feature");
    assert.match(run('git config alias.a1 "!git a2" && git config alias.a2 "!git a3" && git config alias.a3 "!git a4" && git config alias.a4 "!git push origin" && git a1 main') ?? '', /nest too deep/);
  });
  test('push.default and configured refspecs that reach the public branch are refused', () => {
    checkout('feature');
    sh(live, 'config', 'branch.feature.merge', 'refs/heads/main');
    refused('git -c push.default=upstream push');
    sh(live, 'config', 'remote.origin.push', 'refs/heads/feature:refs/heads/main');
    try {
      refused('git push');
    } finally {
      sh(live, 'config', '--unset', 'remote.origin.push');
      sh(live, 'config', '--unset', 'branch.feature.merge');
    }
  });
  test('other branches, tags and the owner flag still work', () => {
    checkout('feature');
    for (const cmd of [
      'git push', 'git push origin', 'git push -u origin HEAD', 'git push origin feature', 'git push origin main:backup',
      'git push --force-with-lease origin task/main-menu', 'git push origin tag v1', 'git push origin refs/tags/v1',
      'git push -u origin "$(git rev-parse --abbrev-ref HEAD)"', 'cd "$APP" && git push -u origin feature',
      'HARNESS_OWNER_PUSH=1 git push origin main', 'env HARNESS_OWNER_PUSH=1 git push --all', 'git commit -m "push origin main"',
    ]) runs(cmd);
    checkout('main');
    runs('git checkout -b fix && git push -u origin HEAD');
    runs('git switch feature && git push');
    runs('git push --tags');
  });
  test('the repo is found by origin, and the flag never opens another remote', () => {
    refused('git push origin main', { cwd: bare, projects: [project({ checkouts: [], repos: ['acme/live'] })] });
    assert.match(run('HARNESS_OWNER_PUSH=1 git push upstream main'), /"upstream" remote/);
  });
  test('no public branches means no change; no public block means the default branch; an unreadable registry guards main', () => {
    checkout('main');
    runs('git push origin main', { projects: [] });
    runs('git push --all', { projects: [project({ public: { branches: [] } })] });
    refused('git push origin main', { projects: [project({ public: null })] });
    const broken = () => {
      throw new Error('bad json');
    };
    assert.match(decide('git push origin main', live, { ...realDeps, registry: broken }), /HARNESS_OWNER_PUSH=1/);
    assert.equal(decide('git push origin feature', live, { ...realDeps, registry: broken }), null);
  });
  test('a git alias is read before the branch is checked', () => {
    checkout('feature');
    for (const cmd of ['git -c alias.p=push p origin main', "git -c alias.p='push origin' p main", 'git config alias.p push && git p origin main', 'git config set alias.p push; git p origin HEAD:main', 'git -c alias.q=p -c alias.p=push q origin main']) refused(cmd);
    sh(live, 'config', 'alias.ship', 'push origin HEAD:main');
    try {
      refused('git ship');
      refused(`cd / && git -C ${live} ship`);
    } finally {
      sh(live, 'config', '--unset', 'alias.ship');
    }
    runs('git -c alias.p=push p origin feature');
    runs('git -c alias.st=status st');
  });
  test('checking out an existing branch again before a bare push runs', () => {
    checkout('main');
    sh(live, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x');
    sh(live, 'branch', 'feature');
    runs('git checkout main && git pull && git checkout feature && git push');
    refused('git checkout feature && git checkout main && git push');
    refused('git checkout notes.txt && git push');
  });
});
