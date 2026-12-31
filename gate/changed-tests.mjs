// Quick check while you work: runs only the tests that reach the files changed since the merge base with origin/main.
// It is not the gate: `.claude/gate.json` runs every test. `--all` runs every test here, and so does anything this script
// cannot place: no merge base with origin/main (a new starter has no such branch), or a changed file with no proven test.
//   node gate/queue.mjs run -- node gate/changed-tests.mjs [--all] [--base <ref>]
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

// This test reads the files of `isDoc` through `git ls-files`, so it names none of them.
const DOCS_TEST = 'test/docs.test.mjs';
export const isDoc = (f) => f.endsWith('.md') && /^(README\.md|RULES\.md|REVIEW\.md)$|^(global|skills|agents|scheduled|starter|starter-wiki)\//.test(f) && !/^skills\/(vendor|security-audit)\//.test(f);

const RELATIVE_LOAD = /(?:\bfrom\s*|\bimport\s*\(?\s*|\bnew URL\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g;
const ROOT_JOIN = /\bjoin\(\s*[A-Z][A-Z_]*\s*,((?:\s*['"][^'"]+['"]\s*,?)+)\)/g;

/** Repo paths that the file `from` loads: relative imports, `new URL('../x')`, and `join(ROOT, 'gate', 'x.mjs')`. */
function loads(from, text) {
  const relative = [...text.matchAll(RELATIVE_LOAD)].map((m) => normalize(join(dirname(from), m[1])));
  const joined = [...text.matchAll(ROOT_JOIN)].map((m) => normalize(join(...[...m[1].matchAll(/['"]([^'"]+)['"]/g)].map((a) => a[1]))).replace(/^(?:\.\.\/)+/, ''));
  return new Set([...relative, ...joined]);
}

/** `start` and every module that loads one of them, directly or through another module. */
function loaders(start, modules, isLoaded) {
  const seen = new Set(start);
  for (const file of seen) for (const m of modules) if (isLoaded(m, file)) seen.add(m);
  return [...seen];
}

/**
 * Tests for the changed paths. `pick` is wide: every test that names the file, a module that names it, or a loader of those.
 * `unplaced` is strict: a name proves nothing, not in a string and not as a test's own file name. A file counts as covered
 * only when it is a test, a doc that the docs test reads, or a .mjs file that a test loads, directly or through a module.
 */
export function testsFor(changed, tests, textOf, modules = []) {
  const loaded = new Map([...tests, ...modules].map((f) => [f, loads(f, textOf(f))]));
  const names = (f, file) => new RegExp(`(?<![\\w-])${basename(file).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(textOf(f));
  const isLoaded = (f, file) => loaded.get(f).has(file);
  const out = new Set();
  const unplaced = [];
  for (const path of changed) {
    const name = basename(path).replace(/\.[^.]+$/, '');
    const own = tests.filter((t) => t === path || basename(t, '.test.mjs') === name || basename(t).startsWith(`${name}-`));
    const docs = isDoc(path) ? tests.filter((t) => t === DOCS_TEST) : [];
    const wide = loaders([path, ...modules.filter((m) => names(m, path))], modules, isLoaded);
    for (const t of [...own, ...docs, ...tests.filter((t) => wide.some((f) => names(t, f)))]) out.add(t);
    const proven = tests.includes(path) || docs.length || (path.endsWith('.mjs') && loaders([path], modules, isLoaded).some((f) => tests.some((t) => isLoaded(t, f))));
    if (!proven) unplaced.push(path);
  }
  return { pick: [...out].sort(), unplaced };
}

function main(argv) {
  const dir = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const tests = readdirSync(join(dir, 'test')).filter((f) => f.endsWith('.test.mjs')).map((f) => `test/${f}`);
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).split('\0').filter(Boolean);
  const mergeBase = (ref) => spawnSync('git', ['merge-base', 'HEAD', ref], { cwd: dir, encoding: 'utf8' }).stdout.trim();
  const i = argv.indexOf('--base');
  const ref = i >= 0 ? argv[i + 1] : 'origin/main';
  if (!ref || ref.startsWith('--')) throw new Error('--base needs a ref');
  let pick = tests;
  if (!argv.includes('--all')) {
    const base = mergeBase(ref);
    if (!base && i >= 0) throw new Error(`no merge base with ${ref}`);
    if (!base) console.log(`No merge base with ${ref}: running all ${tests.length} test files.`);
    else {
      const changed = [...new Set([...git('diff', '--name-only', '--no-renames', '-z', base), ...git('ls-files', '--others', '--exclude-standard', '-z')])];
      if (!changed.length) {
        console.log(`No file changed since ${ref}: no test to run.`);
        return 0;
      }
      const texts = new Map();
      const textOf = (f) => texts.get(f) ?? texts.set(f, existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : '').get(f);
      const modules = git('ls-files', '--cached', '--others', '--exclude-standard', '-z', '*.mjs').filter((f) => !tests.includes(f));
      const found = testsFor(changed, tests, textOf, modules);
      if (found.unplaced.length) console.log(`No proven test for ${found.unplaced.join(', ')}: running all ${tests.length} test files.`);
      else {
        pick = found.pick;
        console.log(`${changed.length} changed file(s), ${pick.length} of ${tests.length} test files. The gate runs them all.`);
      }
    }
  }
  // Under a parent `node --test`, this variable makes the child run no file and exit 0.
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  return spawnSync(process.execPath, ['--test', '--test-concurrency=2', ...pick], { cwd: dir, stdio: 'inherit', env }).status ?? 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
