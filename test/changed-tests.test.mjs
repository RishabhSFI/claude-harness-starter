import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { testsFor } from '../gate/changed-tests.mjs';
import { RULE_FILES } from '../rule-dupes.mjs';

const SCRIPT = fileURLToPath(new URL('../gate/changed-tests.mjs', import.meta.url));
const TESTS = ['test/cos.test.mjs', 'test/cos-ff.test.mjs', 'test/cos-tools.test.mjs', 'test/docs.test.mjs', 'test/walls.test.mjs'];
const TEXT = { 'test/cos-tools.test.mjs': "import '../pr-policy.mjs'" };
const find = (changed, { tests = TESTS, text = TEXT, modules = [] } = {}) => testsFor(changed, tests, (f) => text[f] ?? '', modules);

test('a changed module runs its own tests and the tests that import it', () => {
  assert.deepEqual(find(['cos.mjs']).pick, ['test/cos-ff.test.mjs', 'test/cos-tools.test.mjs', 'test/cos.test.mjs']);
  assert.deepEqual(find(['pr-policy.mjs']).pick, ['test/cos-tools.test.mjs']);
});

test('a changed doc runs the docs test although that test does not name it, and a changed test runs itself', () => {
  assert.deepEqual(find(['skills/cos/reference.md', 'scheduled/resume-paused.md']), { pick: ['test/docs.test.mjs'], unplaced: [] });
  assert.deepEqual(find(['test/walls.test.mjs']).pick, ['test/walls.test.mjs']);
});

test('a file that no test covers is reported', () => {
  assert.deepEqual(find(['pr-policy.mjs', 'gate/new-check.mjs']).unplaced, ['gate/new-check.mjs']);
});

test('a test with a like name is picked, but only a load proves that it covers the file', () => {
  const tests = ['test/make-starter.test.mjs', 'test/queue.test.mjs'];
  const text = { 'test/make-starter.test.mjs': "import '../make-starter.mjs'", 'test/queue.test.mjs': "import '../gate/queue.mjs'" };
  assert.deepEqual(find(['make.mjs'], { tests, text }), { pick: ['test/make-starter.test.mjs'], unplaced: ['make.mjs'] });
  assert.deepEqual(find(['mc/queue.mjs'], { tests, text }), { pick: ['test/queue.test.mjs'], unplaced: ['mc/queue.mjs'] });
  assert.deepEqual(find(['gate/queue.mjs', 'make-starter.mjs'], { tests, text }).unplaced, []);
});

test('a module reached only through another module runs the tests of that module', () => {
  const text = { 'cos.mjs': "import('./startup-size.mjs')", 'test/startup-cap.test.mjs': "new URL('../cos.mjs', import.meta.url)" };
  assert.deepEqual(find(['startup-size.mjs'], { tests: ['test/startup-cap.test.mjs', 'test/walls.test.mjs'], text, modules: ['cos.mjs', 'startup-size.mjs'] }), { pick: ['test/startup-cap.test.mjs'], unplaced: [] });
});

test('a rule file runs the test of the script that reads it', () => {
  const text = { 'rule-dupes.mjs': "const RULE_FILES = ['RULES.md']", 'test/rule-dupes.test.mjs': "import '../rule-dupes.mjs'" };
  const { pick } = find(['RULES.md'], { tests: ['test/docs.test.mjs', 'test/rule-dupes.test.mjs', 'test/walls.test.mjs'], text, modules: ['rule-dupes.mjs'] });
  assert.deepEqual(pick, ['test/docs.test.mjs', 'test/rule-dupes.test.mjs']);
});

test('a .md file that the docs test does not read is not covered by it', () => {
  assert.deepEqual(find(['AGENTS.md', 'wiki/log.md', 'skills/vendor/a/SKILL.md', 'RULES.md']).unplaced, ['AGENTS.md', 'wiki/log.md', 'skills/vendor/a/SKILL.md']);
});

test('a file name in a string is not proof that a test covers the file', () => {
  const files = ['.claude/settings.json', '.key-scan-allow', 'gate/hooks/pre-commit', 'gate/new-check.mjs'];
  const text = { 'test/cos-tools.test.mjs': `for (const f of ${JSON.stringify(files)}) riskOf({}, [f]);` };
  assert.deepEqual(find(files, { text }).unplaced, files);
});

test('in this repo, the cap test and the duplicate test run for the files they check', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const names = (dir, prefix) => readdirSync(join(root, dir)).filter((f) => f.endsWith('.mjs')).map((f) => prefix + f);
  const modules = [...names('.', ''), ...names('gate', 'gate/')];
  const real = (file) => testsFor([file], names('test', 'test/').filter((f) => f.endsWith('.test.mjs')), (f) => readFileSync(join(root, f), 'utf8'), modules).pick;
  assert.ok(real('startup-size.mjs').includes('test/startup-cap.test.mjs'));
  for (const f of RULE_FILES) assert.ok(real(f).includes('test/rule-dupes.test.mjs'), f);
});

const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A repo with a passing test for a.mjs and a failing test for b.mjs, both committed, on branch main. */
function repo({ originMain = true } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'changed-')));
  dirs.push(dir);
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.hooksPath=/dev/null', ...a], { cwd: dir, encoding: 'utf8' });
  mkdirSync(join(dir, 'test'));
  writeFileSync(join(dir, 'a.mjs'), '');
  writeFileSync(join(dir, 'b.mjs'), '');
  writeFileSync(join(dir, 'test/a.test.mjs'), "import { test } from 'node:test';\nimport '../a.mjs';\ntest('a ran', () => {});\n");
  writeFileSync(join(dir, 'test/b.test.mjs'), "import { test } from 'node:test';\nnew URL('../b.mjs', import.meta.url);\ntest('b ran', () => { throw new Error('b is broken'); });\n");
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-qm', 'one');
  if (originMain) git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const run = (...args) => {
    const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: dir, encoding: 'utf8' });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  return { dir, git, run };
}

test('command line: runs only the tests of the changed file, and passes their exit code on', () => {
  const { dir, run } = repo();
  writeFileSync(join(dir, 'a.mjs'), '// changed\n');
  const a = run();
  assert.equal(a.status, 0, a.out);
  assert.match(a.out, /1 changed file\(s\), 1 of 2 test files/);
  assert.match(a.out, /a ran/);
  assert.doesNotMatch(a.out, /b ran/);
  writeFileSync(join(dir, 'b.mjs'), '// changed\n');
  const b = run();
  assert.equal(b.status, 1, b.out);
  assert.match(b.out, /b is broken/);
});

test('command line: --all runs every test', () => {
  const r = repo().run('--all');
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /a ran[\s\S]*b ran/);
});

test('command line: --base compares with that ref, and a ref that does not exist is an error', () => {
  const { dir, git, run } = repo();
  writeFileSync(join(dir, 'a.mjs'), '// changed\n');
  git('commit', '-qam', 'two');
  assert.match(run('--base', 'HEAD~1').out, /1 changed file\(s\), 1 of 2 test files/);
  assert.match(run('--base', 'HEAD').out, /No file changed since HEAD/);
  const bad = run('--base', 'no-such-ref');
  assert.notEqual(bad.status, 0);
  assert.match(bad.out, /no merge base with no-such-ref/);
});

test('command line: with no origin/main (a new starter) it runs every test', () => {
  const r = repo({ originMain: false }).run();
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /No merge base with origin\/main: running all 2 test files/);
  assert.match(r.out, /b is broken/);
});

test('command line: a changed file that no test covers runs every test', () => {
  const { dir, run } = repo();
  writeFileSync(join(dir, 'new-check.mjs'), '');
  const r = run();
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /No proven test for new-check\.mjs: running all 2 test files/);
});

test('command line: a removed or renamed module still counts as changed', () => {
  const { git, run } = repo();
  git('mv', 'b.mjs', 'renamed.mjs');
  const r = run();
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /No proven test for renamed\.mjs/);
  git('mv', 'renamed.mjs', 'a.mjs', '-f');
  assert.match(run().out, /b is broken/);
});

test('command line: a run through a symlink still runs the tests', () => {
  const { dir } = repo({ originMain: false });
  const links = mkdtempSync(join(tmpdir(), 'changed-link-'));
  dirs.push(links);
  symlinkSync(SCRIPT, join(links, 'fast.mjs'));
  const r = spawnSync(process.execPath, [join(links, 'fast.mjs')], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
});
