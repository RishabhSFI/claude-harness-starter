import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ALWAYS_CAP, main, measure } from '../startup-size.mjs';

const COS = fileURLToPath(new URL('../cos.mjs', import.meta.url));
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const startup = (claudeMd) => {
  const dir = mkdtempSync(join(tmpdir(), 'cap-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'CLAUDE.md'), claudeMd);
  return spawnSync(process.execPath, [COS, 'startup', '--claude-dir', dir], { encoding: 'utf8' });
};

test('startup exits non-zero when always-loaded text is over 6 KB', () => {
  const r = startup('rule text\n'.repeat(700));
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /Always loaded .*: 7000 B, cap 6144 B: OVER/);
});

test('startup exits zero under the cap and reports the size', () => {
  const r = startup('short rules\n');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Always loaded .*: 12 B, cap 6144 B: ok/);
});

test('the memory index of the --cwd project counts toward the cap', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cap-'));
  dirs.push(dir);
  const [app, other] = ['app', 'other'].map((name) => join(dir, name));
  const memory = join(dir, 'projects', app.replace(/[^A-Za-z0-9-]/g, '-'), 'memory');
  for (const d of [app, other, memory]) mkdirSync(d, { recursive: true });
  writeFileSync(join(dir, 'CLAUDE.md'), 'x'.repeat(6000));
  writeFileSync(join(memory, 'MEMORY.md'), 'y'.repeat(145));
  const run = (cwd) => spawnSync(process.execPath, [COS, 'startup', '--claude-dir', dir, '--cwd', cwd], { encoding: 'utf8' });
  assert.equal(run(other).status, 0);
  const r = run(app);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /: 6145 B, cap 6144 B: OVER/);
});

test('the real global/CLAUDE.md with its imports fits the cap', () => {
  const home = mkdtempSync(join(tmpdir(), 'cap-'));
  dirs.push(home);
  const claudeDir = join(home, '.claude');
  mkdirSync(claudeDir);
  for (const f of ['CLAUDE.md', 'pstack-models.md']) cpSync(new URL(`../global/${f}`, import.meta.url), join(claudeDir, f));
  const { items } = measure({ claudeDir, home, cwd: home });
  const { bytes } = items.find((i) => i.name === 'CLAUDE.md + imports');
  const alone = ['CLAUDE.md', 'pstack-models.md'].map((f) => statSync(join(claudeDir, f)).size);
  assert.ok(bytes > Math.max(...alone), 'the import is counted');
  assert.ok(bytes <= ALWAYS_CAP, `${bytes} B, cap ${ALWAYS_CAP} B`);
});

test('an option with no value is a usage error', () => {
  const home = mkdtempSync(join(tmpdir(), 'cap-'));
  dirs.push(home);
  for (const args of [['--claude-dir'], ['--cwd'], ['--claude-dir', '--json']]) {
    const r = spawnSync(process.execPath, [COS, 'startup', ...args], { encoding: 'utf8', env: { ...process.env, HOME: home } });
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /^startup: --(claude-dir|cwd) needs a folder$/m);
  }
});

test('a folder that does not exist is an error, not 0 B', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cap-'));
  dirs.push(dir);
  const [missing, file] = ['no-such-folder', 'CLAUDE.md'].map((name) => join(dir, name));
  writeFileSync(file, 'short rules\n');
  const cases = [['--claude-dir', missing], ['--claude-dir', file], ['--claude-dir', dir, '--cwd', missing], ['--claude-dir', missing, '--json']];
  for (const args of cases) {
    const r = spawnSync(process.execPath, [COS, 'startup', ...args], { encoding: 'utf8' });
    assert.equal(r.status, 2, args.join(' ') + r.stdout + r.stderr);
    assert.match(r.stderr, /^startup: --(claude-dir|cwd): no such folder: /m);
    assert.equal(r.stdout, '');
  }
  const noHome = spawnSync(process.execPath, [COS, 'startup'], { encoding: 'utf8', env: { ...process.env, HOME: missing } });
  assert.equal(noHome.status, 2, noHome.stdout + noHome.stderr);
});

test('each call returns its own status and leaves the process exit code alone', (t) => {
  t.mock.method(console, 'log', () => {});
  const dir = mkdtempSync(join(tmpdir(), 'cap-'));
  dirs.push(dir);
  const call = (text) => {
    writeFileSync(join(dir, 'CLAUDE.md'), text);
    return main(['--claude-dir', dir, '--cwd', dir]);
  };
  const before = process.exitCode;
  try {
    assert.equal(call('x'.repeat(ALWAYS_CAP + 1)), 1);
    assert.equal(call('short'), 0);
    assert.equal(process.exitCode, before);
  } finally {
    process.exitCode = before;
  }
});
