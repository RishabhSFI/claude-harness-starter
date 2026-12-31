import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { findDupes, RULE_FILES } from '../rule-dupes.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RULE = 'A merge into the default branch needs the owner yes in this session.';

test('flags a sentence copied into a second file, whatever its markdown', () => {
  const dupes = findDupes({
    'a.md': `# Merges\n\n- **Merges.** ${RULE} Other text here.`,
    'b.md': `Intro line.\n\n| Rule |\n| --- |\n| ${RULE.toUpperCase().replace('OWNER', '`owner`')} |`,
  });
  assert.deepEqual(dupes, [{ sentence: RULE.toLowerCase().replace(/\.$/, ''), files: ['a.md', 'b.md'] }]);
});

test('flags a sentence copied into one cell of a table row, with no full stop', () => {
  const dupes = findDupes({ 'a.md': RULE, 'b.md': `| Rule | Enforced by | Kind |\n| --- | --- | --- |\n| ${RULE.replace('owner', '`owner`').slice(0, -1)} | \`cos.mjs pr-check\` | check |` });
  assert.deepEqual(dupes.map((d) => d.files), [['a.md', 'b.md']]);
});

test('passes on distinct text and on short repeated sentences', () => {
  assert.deepEqual(findDupes({ 'a.md': `${RULE} Run the gate.`, 'b.md': 'Pushes go only to origin and never to upstream remotes. Run the gate.' }), []);
});

test('the real rule files have no sentence in two places', () => {
  const run = spawnSync('node', [join(ROOT, 'rule-dupes.mjs')], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A folder with the script and every rule file but `without`; each file holds its own text, or `text` when given. */
function copy({ without, text } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dupes-'));
  dirs.push(dir);
  cpSync(join(ROOT, 'rule-dupes.mjs'), join(dir, 'rule-dupes.mjs'));
  for (const f of RULE_FILES.filter((f) => f !== without)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), text ?? `Rules of ${f}.`);
  }
  return dir;
}
const run = (script) => spawnSync('node', [script], { encoding: 'utf8' });

test('a built starter has no AGENTS.md: the other rule files are still checked', () => {
  const ok = run(join(copy({ without: 'AGENTS.md' }), 'rule-dupes.mjs'));
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /pass \(4 files\)/);
  assert.equal(run(join(copy({ without: 'AGENTS.md', text: RULE }), 'rule-dupes.mjs')).status, 1);
});

test('the main repo, which has make-starter.mjs, needs AGENTS.md', () => {
  const dir = copy({ without: 'AGENTS.md' });
  writeFileSync(join(dir, 'make-starter.mjs'), '');
  const r = run(join(dir, 'rule-dupes.mjs'));
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /AGENTS\.md/);
});

test('any other missing rule file is an error, not a pass', () => {
  assert.notEqual(run(join(copy({ without: 'RULES.md' }), 'rule-dupes.mjs')).status, 0);
});

test('a run through a symlink still checks', () => {
  const dir = copy({ text: RULE });
  symlinkSync(join(dir, 'rule-dupes.mjs'), join(dir, 'link.mjs'));
  const r = run(join(dir, 'link.mjs'));
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /1 sentence\(s\) in 2\+ rule files/);
});
