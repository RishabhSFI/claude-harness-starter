import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = realpathSync(join(fileURLToPath(import.meta.url), '..', '..'));
const { measure, varying, frontmatter, approxTokens } = await import(join(ROOT, 'startup-size.mjs'));

let tmp;
before(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'start-')));
  writeFileSync(join(tmp, 'extra.md'), 'imported text '.repeat(10));
  writeFileSync(join(tmp, 'CLAUDE.md'), 'Rules, written 2026-11-05.\n\n' + '@' + 'extra.md\n');
  mkdirSync(join(tmp, 'skills', 's1'), { recursive: true });
  writeFileSync(join(tmp, 'skills', 's1', 'SKILL.md'), '---\nname: s1\ndescription: Short.\n---\n\n' + 'body '.repeat(5000));
  mkdirSync(join(tmp, 'agents'));
  writeFileSync(join(tmp, 'agents', 'a.md'), '---\nname: a\ndescription: Agent.\n---\nlong body '.repeat(100));
});
after(() => rmSync(tmp, { recursive: true, force: true }));

describe('startup size', () => {
  test('tokens are chars / 4 and frontmatter excludes the body', () => {
    assert.equal(approxTokens('x'.repeat(40)), 10);
    assert.equal(frontmatter('---\nname: x\n---\nbody'), '---\nname: x\n---');
  });

  test('flags per-session content', () => {
    assert.deepEqual(varying('on 2026-11-10 at 12:30:45'), ['date', 'timestamp']);
    assert.deepEqual(varying('see /private/tmp/claude-1/x'), ['temp path']);
    assert.deepEqual(varying('This message looks like Beta work (/a), but'), ['per-prompt route note']);
    assert.deepEqual(varying('plain stable text'), []);
  });

  test('measures CLAUDE.md with imports, skill frontmatter only, and agents', () => {
    const m = measure({ claudeDir: tmp, home: tmp, cwd: tmp });
    const by = Object.fromEntries(m.items.map((i) => [i.name, i]));
    assert.ok(by['CLAUDE.md + imports'].bytes > 140);
    assert.deepEqual(by['CLAUDE.md + imports'].varies, ['date']);
    assert.ok(by['skill descriptions'].bytes < 100, 'the skill body must not count');
    assert.ok(by['agent descriptions'].bytes > 0);
    assert.equal(m.total.bytes, m.items.reduce((a, i) => a + i.bytes, 0));
  });

  test('cos startup prints one line per item plus a total', () => {
    const r = spawnSync('node', [join(ROOT, 'cos.mjs'), 'startup', '--claude-dir', tmp], { encoding: 'utf8' });
    assert.match(r.stdout, /Total/);
    assert.match(r.stdout, /VARIES: date/);
  });
});

describe('route note once per session', () => {
  test('the hook repeats a route note for one project at most once per session', () => {
    const reg = join(tmp, 'projects.json');
    const dirs = [join(tmp, 'alpha'), join(tmp, 'beta')];
    for (const d of dirs) mkdirSync(d);
    writeFileSync(reg, JSON.stringify({ version: 1, projects: [
      { id: 'alpha', name: 'Alpha App', checkouts: [dirs[0]], aliases: ['alpha app'], keywords: ['alphaword'] },
      { id: 'beta', name: 'Beta Site', checkouts: [dirs[1]], aliases: ['beta site'], keywords: ['betaword'] },
    ] }));
    const env = { ...process.env, COS_SIZE_STATE_DIR: join(tmp, 'st') };
    const fire = (sid) => spawnSync('node', [join(ROOT, 'cos.mjs'), 'hook', '--registry', reg], { env, encoding: 'utf8', input: JSON.stringify({ cwd: dirs[0], prompt: 'fix the beta site', session_id: sid }) }).stdout;
    const first = fire('s1');
    assert.match(first, /looks like Beta Site work/);
    assert.equal(fire('s1'), '');
    assert.match(fire('s2'), /looks like Beta Site work/);
  });
});
