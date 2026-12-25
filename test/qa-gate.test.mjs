import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = realpathSync(join(fileURLToPath(import.meta.url), '..', '..'));
const GATE = join(ROOT, 'gate', 'qa-gate.mjs');

process.env.HARNESS_QUEUE_DIR = mkdtempSync(join(tmpdir(), 'qagate-queue-'));

let repo;
let n = 0;
before(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'qagate-')));
  spawnSync('git', ['init', '-q'], { cwd: repo });
  mkdirSync(join(repo, '.claude', 'loop'), { recursive: true });
});
after(() => rmSync(repo, { recursive: true, force: true }));

// A gate whose one step prints whatever is in out.txt and fails.
const session = (tries = 5) => {
  const sid = `s${++n}`;
  writeFileSync(join(repo, '.claude', 'gate.json'), JSON.stringify({ steps: [{ name: 'tests', run: 'cat out.txt; exit 1' }], tries }));
  writeFileSync(join(repo, '.claude', 'loop', `${sid}.json`), JSON.stringify({ goal: 'g', dir: repo, attempts: 0 }));
  return sid;
};
const output = (text) => writeFileSync(join(repo, 'out.txt'), text);
const stop = (sid) => {
  const r = spawnSync('node', [GATE], { input: JSON.stringify({ session_id: sid, cwd: repo }), encoding: 'utf8' });
  return JSON.parse(r.stdout).reason;
};
const GIVE_UP = /Stop and report/;

test('a gate that retries waits at its first place in the queue, then clears that place', async (t) => {
  const sid = session();
  output('not ok 1 - login works\n');
  const stateFile = join(repo, '.claude', 'loop', `${sid}.json`);
  writeFileSync(stateFile, JSON.stringify({ goal: 'g', dir: repo, attempts: 0, queuedAt: 1234 }));
  const queue = join(repo, 'queue');
  mkdirSync(join(queue, 'slots'), { recursive: true });
  const slot = join(queue, 'slots', 'slot-0.json');
  writeFileSync(slot, JSON.stringify({ pid: process.pid, name: 'holder', dir: '/', at: Date.now() }));
  const env = { ...process.env, HARNESS_QUEUE_DIR: queue, HARNESS_QUEUE_SLOTS: '1' };
  delete env.HARNESS_QUEUE_HELD;
  const gate = spawn('node', [GATE], { env, stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => gate.kill());
  let out = '';
  gate.stdout.on('data', (d) => { out += d; });
  gate.stdin.end(JSON.stringify({ session_id: sid, cwd: repo }));
  const tickets = () => (existsSync(join(queue, 'wait')) ? readdirSync(join(queue, 'wait')) : []);
  for (let i = 0; i < 200 && !tickets().length; i++) await new Promise((r) => setTimeout(r, 50));
  assert.match(tickets()[0], /^000000000001234-/);
  rmSync(slot);
  await new Promise((r) => gate.on('close', r));
  assert.match(JSON.parse(out).reason, /login works/);
  assert.equal('queuedAt' in JSON.parse(readFileSync(stateFile, 'utf8')), false);
});

describe('gate loop convergence', () => {
  test('the same failure twice in a row ends the loop early', () => {
    const sid = session();
    output('not ok 1 - login works\n');
    assert.doesNotMatch(stop(sid), GIVE_UP);
    const second = stop(sid);
    assert.match(second, GIVE_UP);
    assert.match(second, /same way twice/);
    assert.match(second, /draft PR/);
  });

  test('a retry shows the clock and the stop rule', () => {
    const sid = session();
    writeFileSync(join(repo, '.claude', 'loop', `${sid}.json`), JSON.stringify({ goal: 'g', dir: repo, attempts: 0, started: new Date(Date.now() - 12 * 60_000).toISOString() }));
    output('not ok 1 - login works\n');
    assert.match(stop(sid), /Gate on for 12 min\. Stops at 5 tries or the same failure twice\./);
  });

  test('different failures keep going', () => {
    const sid = session();
    output('not ok 1 - login works\n');
    assert.doesNotMatch(stop(sid), GIVE_UP);
    output('not ok 2 - logout works\n');
    assert.doesNotMatch(stop(sid), GIVE_UP);
    output('not ok 1 - login works\n');
    assert.doesNotMatch(stop(sid), GIVE_UP);
  });

  test('runs differing only in timestamps, durations, ports and paths count as the same', { skip: process.platform !== 'darwin' && "macOS only: gate/qa-gate.mjs normalises tmp paths so that /tmp/<dir>/ and /private/var/folders/... match only when tmpdir() is the macOS one" }, () => {
    const sid = session();
    output('Error: connect ECONNREFUSED localhost:3131 at /tmp/a1b2/app.js:4 (12ms) 2026-11-18T10:00:01Z\n');
    assert.doesNotMatch(stop(sid), GIVE_UP);
    output('Error: connect ECONNREFUSED localhost:3199 at /private/var/folders/ab/cdef12/T/x9/app.js:4 (340ms) 2026-11-19T22:41:09Z\n');
    assert.match(stop(sid), GIVE_UP);
  });

  test('passing lines that mention errors are not taken as the failure', () => {
    const sid = session();
    output('ok 1 - returns error on bad input\n# fail 0\nnot ok 2 - login works\n');
    assert.doesNotMatch(stop(sid), GIVE_UP);
    output('ok 1 - returns error on bad input\n# fail 0\nnot ok 3 - logout works\n');
    assert.doesNotMatch(stop(sid), GIVE_UP);
  });

  test('different files or routes are different failures', () => {
    const sid = session();
    output('FAIL /repo/a.test.ts\n');
    stop(sid);
    output('FAIL /repo/b.test.ts\n');
    assert.doesNotMatch(stop(sid), GIVE_UP);
    output('GET /api/users 500\nError: bad\n');
    stop(sid);
    output('GET /api/orders 500\nError: bad\n');
    assert.doesNotMatch(stop(sid), GIVE_UP);
  });

  test('fixing some failures, or noise lines, is not a repeat', () => {
    const sid = session();
    output('not ok 1 - a\nnot ok 2 - b\nnot ok 3 - c\n');
    stop(sid);
    output('not ok 1 - a\n');
    assert.doesNotMatch(stop(sid), GIVE_UP);
    output('npm WARN deprecated x\nconsole.error boom\nnot ok 1 - a\n');
    assert.match(stop(sid), GIVE_UP);
  });

  test('cargo-style passing summaries are not the failure', () => {
    const sid = session();
    output('test result: ok. 5 passed; 0 failed\nerror[E0308]: mismatched types\n');
    stop(sid);
    output('test result: ok. 6 passed; 0 failed\nerror[E0599]: no method\n');
    assert.doesNotMatch(stop(sid), GIVE_UP);
  });

  test('hex ids are normalized but plain numbers and words are not', () => {
    const sid = session();
    output('Error: job deadbeef1 failed on 1234567 defaced\n');
    stop(sid);
    output('Error: job cafe0123a failed on 1234567 defaced\n');
    assert.match(stop(sid), GIVE_UP);
    output('Error: job 1 failed on 1234567\n');
    const s2 = session();
    stop(s2);
    output('Error: job 1 failed on 7654321\n');
    assert.doesNotMatch(stop(s2), GIVE_UP);
  });

  test('turning the gate on or off clears stale dead ends', () => {
    const sid = 'sid-x';
    const dead = join(repo, '.claude', 'loop', `${sid}.deadends.md`);
    writeFileSync(join(repo, '.claude', 'gate.json'), JSON.stringify({ steps: [] }));
    for (const cmd of [['on', 'g'], ['off']]) {
      writeFileSync(dead, '- old\n');
      const r = spawnSync('node', [join(ROOT, 'gate', 'until-ready.mjs'), ...cmd], { cwd: repo, encoding: 'utf8', env: { ...process.env, CLAUDE_CODE_SESSION_ID: sid } });
      assert.equal(r.status, 0, r.stderr);
      assert.ok(!existsSync(dead), cmd[0]);
    }
  });

  test('a huge dead-ends file is capped to its tail', () => {
    const sid = session();
    writeFileSync(join(repo, '.claude', 'loop', `${sid}.deadends.md`), '- first-entry\n' + '- filler\n'.repeat(2000) + '- last-entry\n');
    output('not ok 1 - a\n');
    const r = stop(sid);
    assert.match(r, /last-entry/);
    assert.doesNotMatch(r, /first-entry/);
  });

  test('the signature is kept in .claude/loop', () => {
    const sid = session();
    output('not ok 1 - login works\n');
    stop(sid);
    const state = JSON.parse(readFileSync(join(repo, '.claude', 'loop', `${sid}.json`), 'utf8'));
    assert.equal(state.lastSignature, 'tests: 1 failing | not ok 1 - login works');
  });

  test('tries stays the hard cap', () => {
    const sid = session(2);
    output('not ok 1 - a\n');
    stop(sid);
    output('not ok 2 - b\n');
    assert.match(stop(sid), /still fails after 2 tries/);
  });

  test('dead ends are carried into the retry message and cleaned up at the end', () => {
    const sid = session();
    const dead = join(repo, '.claude', 'loop', `${sid}.deadends.md`);
    output('not ok 1 - a\n');
    assert.match(stop(sid), new RegExp(`append one line to ${dead.replace(/[.]/g, '\\.')}`));
    writeFileSync(dead, '- bumped the timeout: no change\n');
    output('not ok 2 - b\n');
    const retry = stop(sid);
    assert.match(retry, /Dead ends so far/);
    assert.match(retry, /bumped the timeout: no change/);
    output('not ok 3 - c\n');
    stop(sid);
    output('not ok 3 - c\n');
    assert.match(stop(sid), /bumped the timeout: no change/);
    assert.ok(!existsSync(dead));
  });
});

describe('pstack evidence', () => {
  const READY = join(ROOT, 'gate', 'until-ready.mjs');
  const skillCall = (skill, timestamp, id) => JSON.stringify({ type: 'assistant', timestamp, message: { content: [{ type: 'tool_use', id, name: 'Skill', input: { skill } }] } });
  const skillResult = (id, isError) => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: 'x' }] } });
  const T0 = '2020-01-01T10:00:00.000Z';
  let dir;
  let sid;
  let transcript;
  const ran = (skill, note = 'found nothing') => spawnSync('node', [READY, 'ran', skill, note], { cwd: repo, encoding: 'utf8', env: { ...process.env, CLAUDE_CODE_SESSION_ID: sid } });
  const gate = (extra = {}) => {
    const r = spawnSync('node', [GATE], { input: JSON.stringify({ session_id: sid, cwd: repo, transcript_path: transcript, ...extra }), encoding: 'utf8' });
    return JSON.parse(r.stdout).reason;
  };

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'qaevid-'));
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  const start = (lines = [skillCall('pstack:deslop', T0), skillCall('pstack:no-comments', T0)]) => {
    sid = `e${++n}`;
    writeFileSync(join(repo, '.claude', 'gate.json'), JSON.stringify({ steps: [{ name: 'tests', run: 'true' }] }));
    writeFileSync(join(repo, '.claude', 'loop', `${sid}.json`), JSON.stringify({ goal: 'g', dir: repo, attempts: 0 }));
    transcript = join(dir, `${sid}.jsonl`);
    writeFileSync(transcript, `${lines.join('\n')}\n`);
    writeFileSync(join(repo, 'widgets.txt'), `widgets ${sid}\n`);
  };
  const markerFile = () => join(repo, '.claude', 'loop', `${sid}.pstack.json`);

  test('passes with both skill runs in the transcript and fresh markers', () => {
    start();
    assert.equal(ran('deslop').status, 0);
    assert.equal(ran('no-comments').status, 0);
    const reason = gate();
    assert.match(reason, /^Gate passed \(tests, pstack evidence\)/);
    assert.match(reason, /## pstack checklist/);
    assert.ok(!existsSync(markerFile()), 'the marker is cleaned up when the gate passes');
  });

  test('ran fingerprints the folder the gate watches, wherever it is run from', () => {
    start();
    const elsewhere = join(realpathSync(mkdtempSync(join(tmpdir(), 'qaelse-'))), 'wt');
    try {
      spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x'], { cwd: repo });
      assert.equal(spawnSync('git', ['worktree', 'add', '-q', '--detach', elsewhere], { cwd: repo }).status, 0);
      const from = (skill) => spawnSync('node', [READY, 'ran', skill, 'found nothing'], { cwd: elsewhere, encoding: 'utf8', env: { ...process.env, CLAUDE_CODE_SESSION_ID: sid } });
      assert.equal(from('deslop').status, 0);
      assert.equal(from('no-comments').status, 0);
      assert.match(gate(), /^Gate passed/);
    } finally {
      spawnSync('git', ['worktree', 'remove', '--force', elsewhere], { cwd: repo });
    }
  });

  test('passes in a checkout that gitignores .claude/loop', () => {
    start();
    writeFileSync(join(repo, '.gitignore'), '.claude/loop/\n');
    ran('deslop');
    ran('no-comments');
    try {
      assert.match(gate(), /^Gate passed/);
    } finally {
      rmSync(join(repo, '.gitignore'), { force: true });
    }
  });

  test('ran prints a one-line error, not a stack trace, when the tree cannot be fingerprinted', () => {
    const broken = realpathSync(mkdtempSync(join(tmpdir(), 'qabroken-')));
    try {
      spawnSync('git', ['init', '-q'], { cwd: broken });
      writeFileSync(join(broken, '.git', 'index'), 'not an index');
      const r = spawnSync('node', [READY, 'ran', 'deslop', 'found nothing'], { cwd: broken, encoding: 'utf8', env: { ...process.env, CLAUDE_CODE_SESSION_ID: 'x1' } });
      assert.equal(r.status, 1);
      assert.match(r.stderr, /^Couldn't fingerprint/);
      assert.equal(r.stderr.trim().split('\n').length, 1);
    } finally {
      rmSync(broken, { recursive: true, force: true });
    }
  });

  test('fails when the transcript lacks a skill, naming the fix', () => {
    start([skillCall('pstack:deslop', T0), 'not json', JSON.stringify({ type: 'user' })]);
    ran('deslop');
    ran('no-comments');
    const reason = gate();
    assert.match(reason, /pstack evidence/);
    assert.match(reason, /pstack:no-comments was never run/);
    assert.doesNotMatch(reason, /pstack:deslop was never run/);
    assert.match(reason, /until-ready\.mjs ran no-comments/);
  });

  test('fails when a marker is missing', () => {
    start();
    ran('deslop');
    const reason = gate();
    assert.match(reason, /no-comments has no marker/);
    assert.doesNotMatch(reason, /deslop has no marker/);
  });

  test('fails when a file changed after the marker', () => {
    start();
    ran('deslop');
    ran('no-comments');
    writeFileSync(join(repo, 'widgets.txt'), 'edited after\n');
    const reason = gate();
    assert.match(reason, /Code changed after deslop ran/);
    assert.match(reason, /Code changed after no-comments ran/);
  });

  test('fails when the transcript path is absent', () => {
    start();
    ran('deslop');
    ran('no-comments');
    assert.match(gate({ transcript_path: undefined }), /no readable transcript_path/);
    assert.match(gate({ transcript_path: join(dir, 'missing.jsonl') }), /no readable transcript_path/);
  });

  test('fails when a skill ran after its marker was written', () => {
    start([skillCall('pstack:deslop', '2999-01-01T00:00:00.000Z'), skillCall('pstack:no-comments', T0)]);
    ran('deslop');
    ran('no-comments');
    const reason = gate();
    assert.match(reason, /pstack:deslop ran after its marker/);
    assert.doesNotMatch(reason, /no-comments ran after/);
  });

  test('a subagent transcript counts', () => {
    start([skillCall('pstack:deslop', T0)]);
    mkdirSync(join(dir, sid, 'subagents'), { recursive: true });
    writeFileSync(join(dir, sid, 'subagents', 'agent-1.jsonl'), `${skillCall('pstack:no-comments', T0)}\n`);
    ran('deslop');
    ran('no-comments');
    assert.match(gate(), /^Gate passed/);
  });

  test('an evidence failure goes through the failure path: a repeat ends the loop', () => {
    start();
    assert.doesNotMatch(gate(), GIVE_UP);
    assert.match(gate(), GIVE_UP);
  });

  test('every evidence problem is in the failure signature, so recording one skill is progress', () => {
    start([]);
    writeFileSync(transcript, `${skillCall('pstack:deslop', T0)}\n${skillCall('pstack:no-comments', T0)}\n`);
    assert.match(gate(), /deslop has no marker/);
    ran('deslop');
    const second = gate();
    assert.doesNotMatch(second, GIVE_UP);
    assert.match(second, /no-comments has no marker/);
  });

  test('a step that writes a non-ignored file with changing content still passes', () => {
    start();
    const stamp = "require('fs').writeFileSync('stamp.txt', String(Math.random()))";
    writeFileSync(join(repo, '.claude', 'gate.json'), JSON.stringify({ steps: [{ name: 'tests', run: `node -e "${stamp}"` }] }));
    ran('deslop');
    ran('no-comments');
    try {
      assert.match(gate(), /^Gate passed/);
    } finally {
      rmSync(join(repo, 'stamp.txt'), { force: true });
    }
  });

  test('skill calls from before the gate was turned on do not count', () => {
    start([skillCall('pstack:deslop', T0), skillCall('pstack:no-comments', T0)]);
    writeFileSync(join(repo, '.claude', 'loop', `${sid}.json`), JSON.stringify({ goal: 'g', dir: repo, attempts: 0, started: '2020-01-01T11:00:00.000Z' }));
    ran('deslop');
    ran('no-comments');
    const reason = gate();
    assert.match(reason, /pstack:deslop was never run/);
    assert.match(reason, /pstack:no-comments was never run/);
  });

  test('skill calls after the gate was turned on count', () => {
    start([skillCall('pstack:deslop', '2020-01-01T12:00:00.000Z'), skillCall('pstack:no-comments', '2020-01-01T12:00:00.000Z')]);
    writeFileSync(join(repo, '.claude', 'loop', `${sid}.json`), JSON.stringify({ goal: 'g', dir: repo, attempts: 0, started: '2020-01-01T11:00:00.000Z' }));
    ran('deslop');
    ran('no-comments');
    assert.match(gate(), /^Gate passed/);
  });

  test('a skill call whose result is an error does not count', () => {
    start([skillCall('pstack:deslop', T0, 'toolu_1'), skillResult('toolu_1', true), skillCall('pstack:no-comments', T0, 'toolu_2'), skillResult('toolu_2', false)]);
    ran('deslop');
    ran('no-comments');
    const reason = gate();
    assert.match(reason, /pstack:deslop was never run/);
    assert.doesNotMatch(reason, /pstack:no-comments was never run/);
  });

  test('ran rejects other skills and an empty note, and records what it was told', () => {
    start();
    assert.equal(ran('unslop').status, 2);
    assert.equal(ran('deslop', '   ').status, 2);
    assert.ok(!existsSync(markerFile()));
    assert.equal(ran('deslop', 'removed two stray logs').status, 0);
    const marks = JSON.parse(readFileSync(markerFile(), 'utf8'));
    assert.equal(marks.deslop.note, 'removed two stray logs');
    assert.match(marks.deslop.tree, /^[0-9a-f]{40}$/);
    assert.ok(Date.parse(marks.deslop.at));
    assert.equal(marks['no-comments'], undefined);
    spawnSync('node', [READY, 'off'], { cwd: repo, env: { ...process.env, CLAUDE_CODE_SESSION_ID: sid } });
    assert.ok(!existsSync(markerFile()), 'off removes the marker');
  });
});

describe('a step that checked nothing', () => {
  // These test the step runner, not the pstack evidence step.
  before(() => { process.env.GATE_PSTACK = 'off'; });
  after(() => { delete process.env.GATE_PSTACK; });
  // A gate whose one step prints out.txt and exits 0.
  const run = (text) => {
    const sid = session();
    writeFileSync(join(repo, '.claude', 'gate.json'), JSON.stringify({ steps: [{ name: 'tests', run: 'cat out.txt' }] }));
    output(text);
    return stop(sid);
  };

  test('fails when the runner reports zero tests or zero files', () => {
    for (const text of ['ℹ tests 0\nℹ pass 0\n', '# tests 0\n', '\x1b[34mℹ tests 0\x1b[39m\n', 'Ran 0 tests in 0.000s\n\nOK\n', '===== no tests ran in 0.01s =====\n', 'No test files found, exiting with code 0\n', 'Tests:       0 total\n', '  0 passing (2ms)\n', 'checked 0 files\n', 'OK: 0 files checked\n', '0 passed, 0 failed\n', 'warning: No Python files found under the given path(s)\n', '      Tests  no tests\n', 'No tests found\n']) {
      assert.match(run(text), /checked nothing/, JSON.stringify(text));
    }
  });

  test('passes when something ran', () => {
    for (const text of ['ℹ tests 10\nℹ fail 0\n', 'Ran 3 tests in 0.1s\n', '  10 passing (2ms)\n  0 failing\n', 'checked 40 files, 0 findings\n', 'collected 0 items / 2 deselected / 2 selected\n', 'No test found for this patient\n', '10 passed, 0 failed\n', 'ok 1 - shows "No tests found" for an empty folder\n', '']) {
      assert.match(run(text), /Gate passed/, JSON.stringify(text));
    }
  });

  test('a real node --test run over no tests fails', () => {
    const sid = session();
    writeFileSync(join(repo, '.claude', 'gate.json'), JSON.stringify({ steps: [{ name: 'tests', run: 'env -u NODE_TEST_CONTEXT node --test "none-*.test.mjs"' }] }));
    assert.match(stop(sid), /checked nothing/);
  });
});
