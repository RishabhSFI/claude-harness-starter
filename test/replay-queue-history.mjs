// Run with node --test test/replay-queue-history.mjs in a checkout with the shared queue history.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import test from 'node:test';
import { legacyConflict } from '../coord.mjs';

test('replay all reviewed queue states against a live item and branch', t => {
  const revision = '2c7390b2a69a2035dd384199db3881ec6a95458c';
  const cwd = import.meta.dirname + '/..';
  if (spawnSync('git', ['cat-file', '-e', revision], { cwd }).status !== 0) {
    return t.skip('This checkout lacks the reviewed queue history');
  }
  const history = execFileSync('git', ['log', '-p', revision, '--', 'wiki/topics/owner-requests.md'],
    { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const states = new Set();
  for (const line of history.split(/\r?\n/)) {
    if (!/^[+-]- \d{4}-\d\d-\d\d(?:T| )/.test(line)) continue;
    const fields = line.split('|');
    if (fields.length >= 3) states.add(fields.at(-1).trim().toLowerCase());
  }
  assert.equal(states.size, 523);

  // Only the reviewed history has known outcomes. Never infer new releases from a prefix in production.
  const now = new Date('2026-12-21T10:00Z');
  const note = '- 2026-12-21 agy | shop:pr-9 | task/fix | ';
  const live = note + 'working\n';
  let finished = 0;
  for (const [index, state] of [...states].entries()) {
    const complete = /^(?:done|released|merged|closed)\b/.test(state);
    if (complete) finished++;
    for (const [item, branch] of [['shop:9', 'codex/other'], ['shop:other', 'task/fix']]) {
      const blocks = (suffix) => legacyConflict(live + note + suffix, item, branch, now, undefined, 'codex');
      assert.equal(blocks(state), !complete, 'Historical state ' + (index + 1) + ' for ' + item);
      if (complete) assert.ok(blocks(state + ' still working'), 'Extra text must keep the claim live');
    }
  }
  assert.equal(finished, 34);
  t.diagnostic(states.size + ' distinct states, ' + finished + ' completions. Item and branch checks passed.');
});
