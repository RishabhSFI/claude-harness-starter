// The slip the agent-text eval's judge flagged most: a hand-edited import or destructuring
// list with no space after a comma or around `=`. No linter runs here, so this test does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SLIP = /^\s*(?:import|const|let)\s*\{(?:[^}'"`]*,\S|[^}'"`]*\}(?:=|from\b))/;

test('import and destructuring lists are spaced', () => {
  const files = execFileSync('git', ['ls-files', '*.mjs', ':!vendor', ':!skills'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean);
  const bad = files.flatMap((f) =>
    readFileSync(ROOT + f, 'utf8').split('\n').flatMap((line, i) => (SLIP.test(line) ? [`${f}:${i + 1}: put a space after each comma and around the closing brace: ${line.trim()}`] : [])));
  assert.deepEqual(bad, []);
});
