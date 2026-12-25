import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { addedLines, main, readAllow, render, scanAdded, scanCommit, secretFile } from '../gate/key-scan.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
// Every sample key is built from parts, so this file holds no line that looks like a key (the scan reads this file too).
const A = 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0u1V2';
const STRIPE = ['sk', 'live', A.slice(0, 24)].join('_');
const GH_OAUTH = `gho_${A.slice(0, 36)}`;
const DB = `${'postgres'}://app:${A.slice(0, 16)}@db.app.invalid:5432/app`;
const DASHES = '-'.repeat(5);
const SAMPLES = {
  'stripe secret key': STRIPE,
  'github token': GH_OAUTH,
  'google oauth client secret': `GOCSPX-${A.slice(0, 28)}`,
  'sendgrid key': `SG.${A.slice(0, 22)}.${A.slice(0, 40)}`,
  'npm token': `npm_${A.slice(0, 36)}`,
  'supabase access token': `sbp_${'0123456789abcdef'.repeat(3).slice(0, 40)}`,
  'hugging face token': `hf_${A.slice(0, 34)}`,
  'roblox login cookie': ['_|WARNING:', '-DO-NOT-SHARE-THIS', `.--Sharing-this-will-allow-someone-to-log-in-as-you|_${A}`].join(''),
  'database url with password': DB,
  'url with password': `${'https'}://deploy:${A.slice(0, 16)}@git.app.invalid/app.git`,
  'private key': `${DASHES}BEGIN RSA ${'PRIVATE'} KEY${DASHES}`,
  'pgp private key': `${DASHES}BEGIN PGP ${'PRIVATE'} KEY BLOCK${DASHES}`,
  'aws access key id': `AK${'IA'}${'ABCDEFGHIJKLMNOP'}`,
  'aws secret access key': `aws_secret_access_key = ${A.slice(0, 40)}`,
  'slack token': `xo${'xb'}-${A.slice(0, 24)}`,
  'google api key': `AI${'za'}${A.slice(0, 35)}`,
};

let tmp;
before(() => { tmp = mkdtempSync(join(tmpdir(), 'key-scan-')); });
after(() => rmSync(tmp, { recursive: true, force: true }));

const ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];
const git = (cwd, ...args) => spawnSync('git', [...ID, ...args], { cwd, encoding: 'utf8' });
const newRepo = (name) => {
  const dir = join(tmp, name);
  mkdirSync(dir, { recursive: true });
  assert.equal(git(dir, 'init', '-q', '-b', 'main').status, 0);
  writeFileSync(join(dir, 'README.md'), 'hello\n');
  git(dir, 'add', '.');
  assert.equal(git(dir, 'commit', '-q', '-m', 'first').status, 0);
  return dir;
};
const commitAll = (dir, msg = 'x') => { git(dir, 'add', '-A'); assert.equal(git(dir, 'commit', '-q', '--no-verify', '-m', msg).status, 0); };
const sha = (dir, ref = 'HEAD') => git(dir, 'rev-parse', ref).stdout.trim();
const run = (dir, argv = [], stdin = null) => {
  const out = [];
  const code = main(argv, { cwd: dir, out: (l) => out.push(l), err: (l) => out.push(l), stdin });
  return { code, text: out.join('\n') };
};

describe('key-scan patterns', () => {
  test('finds the key shapes that matter in source and keeps no part of the value', () => {
    for (const [kind, value] of Object.entries(SAMPLES)) {
      const hits = scanAdded(`const x = "${value}";`, 'a.js:1');
      assert.ok(hits.some((h) => h.kind === kind), `${kind}: ${JSON.stringify(hits)}`);
      for (const h of hits) {
        assert.deepEqual(Object.keys(h).sort(), ['chars', 'kind', 'where'], 'a finding is a place, a kind and a length');
        assert.ok(!JSON.stringify(h).includes(value.slice(0, 6)), `${kind}: no part of the value is kept`);
      }
    }
    assert.deepEqual(scanAdded('const total = price * 2; // sk_live in a comment is not a key', 'a.js:1'), []);
    assert.deepEqual(scanAdded('const re_download_filename = pick(re_try_count_limit);', 'a.js:1'), [], 'a snake_case name is not a Resend key');
  });
  test('a sample password, a value read from the environment or a local database is not a leak; a real-looking one is', () => {
    for (const ok of ['postgres://postgres:postgres@localhost:5432/app', 'postgresql://user:password@db.app.invalid/app', 'mysql://root:${DB_PASSWORD}@prod.app.invalid/app', 'postgres://app:${process.env.DB_PASS}@prod.app.invalid/app', 'redis://default:{{ redis_password }}@cache.app.invalid', 'postgres://app:<password>@prod.app.invalid/app', `postgres://app:${A.slice(0, 12)}@127.0.0.1/app`, 'https://docs.app.invalid/a:b@c']) {
      assert.deepEqual(scanAdded(`url=${ok}`, '.env.example:1'), [], ok);
    }
    for (const ok of ['http://localhost:5173/@vite/client', 'https://registry.npmjs.org:443/@types/node', 'http://example.com:8080/u?next=/@scope/pkg', 'http://example.com:8080/#/@user', 'http://[::1]:5173/@vite/client']) assert.deepEqual(scanAdded(`src=${ok}`, 'a.ts:1'), [], ok);
    for (const pw of [`${A.slice(0, 8)}/${A.slice(9, 17)}`, `${A.slice(0, 6)}/9${A.slice(7, 13)}`, `9/${A.slice(0, 6)}+${A.slice(7, 12)}==`, `2024/${A.slice(0, 8)}!`]) assert.deepEqual(scanAdded(`url=${'postgres'}://app:${pw}@db.prod.invalid/x`, 'a:1').map((f) => f.kind), ['database url with password'], 'a password with a slash in it is still found');
    for (const u of [`${'postgres'}://app:9/${A.slice(0, 6)}@dbhost/x`, `${'redis'}://:9/${A.slice(0, 6)}@cache:6379`]) assert.equal(scanAdded(`url=${u}`, 'a:1').length, 1, `${u}: only http and ws URLs get the port-and-path skip`);
    for (const [scheme, sep] of [['https', '#'], ['https', '?'], ['wss', '#']]) assert.equal(scanAdded(`url=${scheme}://u:${A.slice(0, 5)}${sep}${A.slice(6, 17)}@api.prod.invalid/x`, 'a:1').length, 1, `${scheme} with ${sep} in the password`);
    for (const host of ['db', 'postgres', 'redis', 'mongo']) assert.equal(scanAdded(`url=${'postgres'}://app:${A.slice(0, 14)}@${host}/x`, 'a:1').length, 1, `${host}: a real password on a compose host`);
    assert.equal(scanAdded(`url=${'postgres'}://app:test@${A.slice(0, 12)}@db.prod.invalid/x`, 'a:1').length, 1, 'a password that holds an @ and starts with a sample word');
    for (const [scheme, sep] of [['postgres', '#'], ['postgres', '?'], ['redis', '#'], ['redis', '?']]) assert.equal(scanAdded(`url=${scheme}://app:${A.slice(0, 5)}${sep}${A.slice(6, 17)}@db.prod.invalid/x`, 'a:1').length, 1, `${scheme} with ${sep} in the password`);
    for (const u of [`${'postgres'}://admin@myserver:${A.slice(0, 12)}@myserver.db.prod.invalid:5432/db`, `${'postgres'}://u:${A.slice(0, 12)}@/db?host=/var/run/postgresql`]) assert.equal(scanAdded(`url=${u}`, 'a:1').length, 1, 'a user name with an @, or a socket URL with no host, still has a password');
    assert.deepEqual(scanAdded(`url=${DB}`, 'a:1').map((f) => f.kind), ['database url with password']);
    assert.deepEqual(scanAdded(`url=${'redis'}://default:${A.slice(0, 16)}@cache.app.invalid:6379`, 'a:1').map((f) => f.kind), ['url with password']);
    assert.deepEqual(scanAdded(`url=${'redis'}://:${A.slice(0, 16)}@cache.app.invalid`, 'a:1').map((f) => f.kind), ['url with password'], 'no user name before the password');
  });
  test('a key in a file with NUL bytes between the letters (UTF-16) is still found', () => {
    assert.equal(scanAdded([...`k = ${STRIPE}`].join('\0'), 'a.txt:1')[0]?.kind, 'stripe secret key');
  });
  test('a .key or .pem file is still named, with a note that it may not be a key', () => {
    assert.match(secretFile('deck/Q3 plan.key'), /key file \(check: may be a Keynote file/);
    assert.match(secretFile('certs/ca-bundle.pem'), /pem file \(check: may be a public certificate/);
  });
  test('files that are secrets by name', () => {
    for (const f of ['.env', 'apps/web/.env.local', '.env.production', '.envrc', 'deploy/prod.env', 'prod.local.env', '.env-production', 'certs/server.pem', 'deploy/id_ed25519', 'harness-steward.key', 'service-account-prod.json', 'credentials.json', '.netrc']) assert.ok(secretFile(f), f);
    for (const f of ['.env.local.example', '.env.production.sample', 'config/.env.staging.template', '.env.example', '.env-example', '.env.sample', 'apps/web/.env.template', 'example.env', 'id_ed25519.pub', 'src/env.ts', 'docs/keys.md', 'lib/keystore.ts', 'package.json']) assert.equal(secretFile(f), null, f);
  });
  test('added lines carry their file and line number; removed and context lines are ignored', () => {
    const diff = ['diff --git a/src/a.js b/src/a.js', '--- a/src/a.js', '+++ b/src/a.js', '@@ -3,0 +4,2 @@ function x() {', '+one', '+two', '@@ -9 +11 @@', '-old', '+new', 'diff --git a/gone.js b/gone.js', '--- a/gone.js', '+++ /dev/null', '@@ -1 +0,0 @@', '-x'].join('\n');
    assert.deepEqual(addedLines(diff), [{ commit: '', file: 'src/a.js', line: 4, text: 'one' }, { commit: '', file: 'src/a.js', line: 5, text: 'two' }, { commit: '', file: 'src/a.js', line: 11, text: 'new' }]);
    const plus = ['diff --git a/a b/a', '--- a/a', '+++ b/a', '@@ -0,0 +1,2 @@', '+++ b/not-a-header', '+x'].join('\n');
    assert.deepEqual(addedLines(plus).map((l) => [l.file, l.text]), [['a', '++ b/not-a-header'], ['a', 'x']], 'an added line that starts with ++ stays a line of the same file');
  });
  test('.key-scan-allow: exact file paths only, a # starts a comment only at the start of a line, and every skipped file is named', () => {
    assert.deepEqual(readAllow('# samples\ntest/a.test.mjs  \nsrc/#x\n\ntest/fixtures/\n'), ['test/a.test.mjs', 'src/#x', 'test/fixtures/']);
    const lines = [{ commit: '', file: 'test/fixtures/keys.txt', line: 1, text: STRIPE }, { commit: '', file: 'src/pay.js', line: 9, text: STRIPE }];
    const folder = scanCommit(lines, ['test/fixtures/.env'], ['test/fixtures/', 'test/fixtures']);
    assert.deepEqual(folder.findings.map((f) => f.where), ['test/fixtures/keys.txt:1', 'src/pay.js:9', 'test/fixtures/.env'], 'a folder entry skips nothing');
    const r = scanCommit(lines, ['test/fixtures/.env', 'src/pay.js'], ['test/fixtures/keys.txt', 'test/fixtures/.env']);
    assert.deepEqual(r.findings.map((f) => f.where), ['src/pay.js:9']);
    assert.equal(r.skipped, 2);
    assert.deepEqual(r.skippedIn, ['test/fixtures/.env (1)', 'test/fixtures/keys.txt (1)']);
    const text = render({ ...r, findings: [], folders: ['test/fixtures/'], allowChanged: true }, 'the staged changes');
    assert.match(text, /^key-scan: no findings, but 2 match\(es\) were skipped by \.key-scan-allow/);
    assert.ok(!/clean/.test(text), 'a scan that skipped a match never says clean');
    assert.match(text, /skipped by \.key-scan-allow: test\/fixtures\/keys\.txt \(1\)/);
    assert.match(text, /lists a folder \(test\/fixtures\/\)/);
    assert.match(text, /this change edits \.key-scan-allow/);
  });
});

describe('key-scan on a real repo', () => {
  test('staged changes: a key or a secret file stops it, a clean change passes, and unstaged work is not read', () => {
    const dir = newRepo('staged');
    writeFileSync(join(dir, 'ok.js'), 'export const a = 1;\n');
    git(dir, 'add', 'ok.js');
    writeFileSync(join(dir, 'unstaged.js'), `const k = "${STRIPE}";\n`);
    assert.deepEqual(run(dir), { code: 0, text: 'key-scan: clean (the staged changes)' });

    writeFileSync(join(dir, 'pay.js'), `line one\nconst k = "${STRIPE}";\n`);
    writeFileSync(join(dir, '.env.local'), 'A=1\n');
    git(dir, 'add', 'pay.js', '.env.local');
    const bad = run(dir);
    assert.equal(bad.code, 1);
    assert.match(bad.text, /^key-scan: 2 finding\(s\) in the staged changes/);
    assert.match(bad.text, /^ {2}pay\.js:2: stripe secret key \(\d+ chars\)$/m);
    assert.match(bad.text, /^ {2}\.env\.local: env file$/m);
    assert.ok(!bad.text.includes(STRIPE.slice(0, 12)), 'no part of the secret is printed');
    assert.ok(!run(dir, ['--json']).text.includes(STRIPE.slice(0, 12)), 'nor in the JSON');
  });
  test('the allow list is read from git, never from the folder: an untracked list hides nothing', () => {
    const dir = newRepo('allow');
    writeFileSync(join(dir, 'pay.js'), `const k = "${STRIPE}";\n`);
    git(dir, 'add', 'pay.js');
    writeFileSync(join(dir, '.key-scan-allow'), 'pay.js\n');
    assert.equal(run(dir).code, 1, 'the list is in the folder but not staged, so it is in no commit');

    git(dir, 'add', '.key-scan-allow');
    const staged = run(dir);
    assert.equal(staged.code, 0);
    assert.match(staged.text, /^key-scan: no findings, but 1 match\(es\) were skipped/);
    assert.match(staged.text, /skipped by \.key-scan-allow: pay\.js \(1\)/);
    assert.match(staged.text, /this change edits \.key-scan-allow/);

    writeFileSync(join(dir, 'my sample.txt'), `k=${STRIPE}\n`);
    writeFileSync(join(dir, '.key-scan-allow'), 'pay.js\nmy sample.txt\n');
    git(dir, 'add', '-A');
    assert.match(run(dir).text, /skipped by \.key-scan-allow: my sample\.txt \(1\)/, 'a listed path can hold a space');
  });
  test('a line typed into a merge commit, a key in a commit message or a file name, and a file moved off the skip list are found', () => {
    const dir = newRepo('merge-own');
    git(dir, 'switch', '-q', '-c', 'pr');
    writeFileSync(join(dir, 'a.js'), 'x\n');
    commitAll(dir, 'pr work');
    git(dir, 'switch', '-q', 'main');
    writeFileSync(join(dir, 'b.js'), 'y\n');
    commitAll(dir, 'main work');
    git(dir, 'switch', '-q', 'pr');
    git(dir, 'merge', '-q', '--no-commit', '--no-ff', 'main');
    writeFileSync(join(dir, 'm.txt'), `k=${STRIPE}\n`);
    git(dir, 'add', 'm.txt');
    assert.equal(git(dir, 'commit', '-q', '--no-verify', '-m', 'merge').status, 0);
    git(dir, 'rm', '-q', 'm.txt');
    commitAll(dir, 'tidy');
    const r = run(dir, ['--range', 'main..pr']);
    assert.equal(r.code, 1, 'the merge commit is read against its first parent');
    assert.match(r.text, /m\.txt:1: stripe secret key/);
    assert.equal(run(dir, ['--history']).code, 1);

    const msg = newRepo('message');
    writeFileSync(join(msg, 'a.js'), 'x\n');
    git(msg, 'add', '-A');
    assert.equal(git(msg, 'commit', '-q', '--no-verify', '-m', `use ${STRIPE}`).status, 0);
    const m = run(msg, ['--history', '1']);
    assert.equal(m.code, 1);
    assert.match(m.text, /^ {2}[0-9a-f]{7} commit message: stripe secret key/m);
    assert.ok(!m.text.includes(STRIPE.slice(0, 12)));

    const named = newRepo('named');
    writeFileSync(join(named, `note-${STRIPE}.txt`), `k=${GH_OAUTH}\n`);
    mkdirSync(join(named, 'we"ird'));
    writeFileSync(join(named, 'we"ird', '.env'), 'A=1\n');
    git(named, 'add', '-A');
    const n = run(named);
    assert.equal(n.code, 1);
    assert.match(n.text, /stripe secret key in a file name/);
    assert.match(n.text, /github token/);
    assert.match(n.text, /env file/, 'a name git would put in quotes is still read');
    assert.ok(!n.text.includes(STRIPE.slice(0, 12)), 'a name that holds a key is never printed');

    const moved = newRepo('moved');
    writeFileSync(join(moved, 'sample.txt'), `k=${STRIPE}\n`);
    writeFileSync(join(moved, '.key-scan-allow'), 'sample.txt\n');
    commitAll(moved, 'a listed sample');
    git(moved, 'mv', 'sample.txt', 'config.txt');
    assert.match(run(moved).text, /config\.txt:1: stripe secret key/, 'the list names the old path only');
  });
  test('a repo\'s own git settings cannot hide lines from the scan', () => {
    const dir = newRepo('config');
    git(dir, 'config', 'diff.noprefix', 'true');
    git(dir, 'config', 'diff.hide.textconv', 'true');
    writeFileSync(join(dir, '.gitattributes'), '*.dat diff=hide\n');
    mkdirSync(join(dir, 'b'));
    writeFileSync(join(dir, 'b', 'sample.txt'), `k=${STRIPE}\n`);
    writeFileSync(join(dir, 's.dat'), `k=${GH_OAUTH}\n`);
    git(dir, 'add', '-A');
    const r = run(dir);
    assert.match(r.text, /^ {2}b\/sample\.txt:1: stripe secret key/m);
    assert.match(r.text, /^ {2}s\.dat:1: github token/m);

    const root = join(tmp, 'rootless');
    mkdirSync(root);
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'log.showRoot', 'false');
    writeFileSync(join(root, 'k.js'), `const t = "${GH_OAUTH}";\n`);
    commitAll(root, 'first');
    assert.equal(run(root, ['--push'], `refs/heads/main ${sha(root)} refs/heads/main ${'0'.repeat(40)}\n`).code, 1, 'the first commit of a repo is read');
  });
  test('--push: a source with a space, a tag on a file, a line it cannot read, and commits only another remote has', () => {
    const dir = newRepo('push-odd');
    const zero = '0'.repeat(40);
    writeFileSync(join(dir, 'k.js'), `const t = "${GH_OAUTH}";\n`);
    commitAll(dir, 'two words');
    const tip = sha(dir);
    assert.equal(run(dir, ['--push'], `HEAD^{/two words} ${tip} refs/heads/x ${zero}\n`).code, 1, 'the source of a push can hold a space');
    const bad = run(dir, ['--push'], 'not a push line\n');
    assert.equal(bad.code, 2);
    assert.match(bad.text, /^key-scan: could not run: /);
    const blob = git(dir, 'hash-object', '-w', 'k.js').stdout.trim();
    const tag = run(dir, ['--push'], `refs/tags/kb ${blob} refs/tags/kb ${zero}\n`);
    assert.equal(tag.code, 2, 'a tag on a file cannot be scanned, so it is not a pass');
    assert.match(tag.text, /^key-scan: could not run: a pushed tag or ref does not point at a commit/);
    git(dir, 'update-ref', 'refs/remotes/contributor/feature', tip);
    assert.equal(run(dir, ['--push', 'origin'], `refs/heads/review ${tip} refs/heads/review ${zero}\n`).code, 1, 'what another remote has is still new to this one');
    assert.equal(run(dir, ['--push', 'contributor'], `refs/heads/review ${tip} refs/heads/review ${zero}\n`).code, 0);
  });
  test('a local git replace ref cannot hide a commit from the scan', () => {
    const dir = newRepo('replace-ref');
    writeFileSync(join(dir, 'k.js'), `const k = "${STRIPE}";\n`);
    commitAll(dir, 'key');
    const bad = sha(dir);
    git(dir, 'switch', '-q', '-c', 'twin', 'HEAD~1');
    writeFileSync(join(dir, 'k.js'), 'clean\n');
    commitAll(dir, 'clean twin');
    const good = sha(dir);
    git(dir, 'replace', bad, good);
    const r = run(dir, ['--range', `${sha(dir, 'main~1') || 'HEAD~1'}..${bad}`]);
    assert.equal(r.code, 1, r.text);
    assert.match(r.text, /k\.js:1: stripe secret key/);
  });
  test('a file git calls binary, and a link that became a real file, are still read', () => {
    const dir = newRepo('binary');
    writeFileSync(join(dir, 'blob.bin'), Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from(`\nk=${STRIPE}\n`)]));
    writeFileSync(join(dir, 'wide.txt'), Buffer.from(`﻿k = ${GH_OAUTH}\n`, 'utf16le'));
    git(dir, 'add', '.');
    const r = run(dir);
    assert.equal(r.code, 1);
    assert.match(r.text, /blob\.bin:2: stripe secret key/);
    assert.match(r.text, /wide\.txt:1: github token/);

    const two = newRepo('typechange');
    symlinkSync('README.md', join(two, 'conf'));
    commitAll(two, 'a link');
    unlinkSync(join(two, 'conf'));
    writeFileSync(join(two, 'conf'), `k=${STRIPE}\n`);
    git(two, 'add', '-A');
    assert.match(run(two).text, /conf:1: stripe secret key/);
  });
  test('--range reads each commit of a branch, so a key that a later commit removed is still found, and the allow list comes from the base', () => {
    const dir = newRepo('range');
    git(dir, 'switch', '-q', '-c', 'task/x');
    writeFileSync(join(dir, 'a.js'), `const t = "${GH_OAUTH}";\n`);
    commitAll(dir, 'add');
    const added = sha(dir).slice(0, 7);
    writeFileSync(join(dir, 'a.js'), 'const t = process.env.T;\n');
    commitAll(dir, 'remove');
    const r = run(dir, ['--range', 'main..task/x']);
    assert.equal(r.code, 1, 'the key is in the history that a merge would bring in');
    assert.match(r.text, new RegExp(`^ {2}${added} a\\.js:1: github token \\(40 chars\\)$`, 'm'), 'named with the commit that added it');

    writeFileSync(join(dir, '.key-scan-allow'), 'a.js\n');
    commitAll(dir, 'allow my own key');
    const own = run(dir, ['--range', 'main..task/x']);
    assert.equal(own.code, 1, 'an entry the branch adds for itself hides nothing from its reviewer');
    assert.match(own.text, /this change edits \.key-scan-allow/);

    const hist = run(dir, ['--history']);
    assert.equal(hist.code, 0, 'the history scan reads the list at HEAD');
    assert.match(hist.text, /skipped by \.key-scan-allow: a\.js \(1\)/);
    assert.equal(run(dir, ['--history', '1']).code, 0, 'the last commit alone adds no key');
    git(dir, 'switch', '-q', 'main');
    assert.equal(run(dir, ['--history', '1']).code, 0);
    const all = JSON.parse(run(dir, ['--history', '--json']).text);
    assert.equal(all.findings.length, 1, 'main has no allow list, and --history reads every branch');
  });
  test('--push reads every commit being pushed: a new branch, and new commits on a branch the remote has', () => {
    const dir = newRepo('push');
    const zero = '0'.repeat(40);
    const base = sha(dir);
    git(dir, 'switch', '-q', '-c', 'task/y');
    writeFileSync(join(dir, 'ok.js'), 'export const a = 1;\n');
    commitAll(dir, 'fine');
    assert.match(run(dir, ['--push'], `refs/heads/task/y ${sha(dir)} refs/heads/task/y ${base}\n`).text, /^key-scan: clean \(the 1 branch\(es\) being pushed\)$/);

    writeFileSync(join(dir, 'k.js'), `const t = "${GH_OAUTH}";\n`);
    commitAll(dir, 'key');
    writeFileSync(join(dir, 'k.js'), 'const t = 1;\n');
    commitAll(dir, 'key removed');
    const tip = sha(dir);
    assert.equal(run(dir, ['--push'], `refs/heads/task/y ${tip} refs/heads/task/y ${base}\n`).code, 1, 'new commits on a known branch');
    assert.equal(run(dir, ['--push'], `refs/heads/task/y ${tip} refs/heads/task/y ${zero}\n`).code, 1, 'a branch the remote does not have yet');
    assert.equal(run(dir, ['--push'], `(delete) ${zero} refs/heads/old ${base}\n`).code, 0, 'deleting a remote branch pushes no commit');
    assert.equal(run(dir, ['--push'], '').code, 0);
  });
  test('could not run is exit 2, never a pass, and every result starts with "key-scan: "', () => {
    const plain = join(tmp, 'plain');
    mkdirSync(plain);
    const dir = newRepo('badrange');
    for (const r of [run(plain), run(dir, ['--range', 'nope']), run(dir, ['--range', 'main..no-such-branch'])]) {
      assert.equal(r.code, 2);
      assert.match(r.text, /^key-scan: could not run: /);
    }
  });
  test('run through a link to the harness folder, the scan still runs (it once printed nothing and passed)', () => {
    const dir = newRepo('linked');
    writeFileSync(join(dir, 'pay.js'), `const k = "${STRIPE}";\n`);
    git(dir, 'add', '.');
    const link = join(tmp, 'harness-link');
    symlinkSync(ROOT, link);
    const r = spawnSync('node', [join(link, 'gate', 'key-scan.mjs')], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /^key-scan: 1 finding/);
  });
});

describe('the key scan hooks', () => {
  const HOOKS = join(ROOT, 'gate', 'hooks');
  const hooked = (dir, args, env = {}) => spawnSync('git', [...ID, '-c', `core.hooksPath=${HOOKS}`, ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, HARNESS_DIR: ROOT, ...env } });
  const commit = (dir, env) => hooked(dir, ['commit', '-q', '-m', 'x'], env);
  test('pre-commit stops a commit that adds a key, lets a clean one through, and still runs the repo\'s own hook', () => {
    const dir = newRepo('hook');
    writeFileSync(join(dir, 'pay.js'), `const k = "${STRIPE}";\n`);
    git(dir, 'add', '.');
    const stopped = commit(dir);
    assert.notEqual(stopped.status, 0);
    assert.match(stopped.stderr, /pay\.js:1: stripe secret key/);
    assert.match(stopped.stderr, /Commit stopped by the key scan/);
    assert.ok(!stopped.stderr.includes(STRIPE.slice(0, 12)));

    writeFileSync(join(dir, 'pay.js'), 'const k = process.env.K;\n');
    git(dir, 'add', '.');
    const local = join(dir, '.git', 'hooks', 'pre-commit.local');
    writeFileSync(local, '#!/bin/sh\necho "repo hook ran" >&2\nexit 3\n');
    chmodSync(local, 0o755);
    const own = commit(dir);
    assert.equal(own.status, 1, 'the repo\'s own hook still decides');
    assert.match(own.stderr, /repo hook ran/);
    rmSync(local);
    const ok = commit(dir);
    assert.equal(ok.status, 0, ok.stderr);
  });
  test('a scan that could not run, or that printed nothing, stops the commit and says why', () => {
    const dir = newRepo('hook-missing');
    writeFileSync(join(dir, 'a.js'), 'x\n');
    git(dir, 'add', '.');
    const gone = commit(dir, { HARNESS_DIR: join(tmp, 'no-harness') });
    assert.notEqual(gone.status, 0);
    assert.match(gone.stderr, /could not run: .*key-scan-hook\.sh is missing, so nothing was scanned/);

    const quiet = join(tmp, 'quiet-harness');
    mkdirSync(join(quiet, 'gate', 'hooks'), { recursive: true });
    spawnSync('cp', [join(HOOKS, 'key-scan-hook.sh'), join(quiet, 'gate', 'hooks')]);
    writeFileSync(join(quiet, 'gate', 'key-scan.mjs'), '// prints nothing and exits 0\n');
    const silent = commit(dir, { HARNESS_DIR: quiet });
    assert.notEqual(silent.status, 0, 'silence is not a pass');
    assert.match(silent.stderr, /could not run: the scan printed no result, so this commit was not scanned/);
  });
  test('a hook that is another copy of the key scan hook is not handed over to (it once called itself for ever)', () => {
    const dir = newRepo('hook-loop');
    const copy = join(tmp, 'harness-copy');
    mkdirSync(join(copy, 'gate'), { recursive: true });
    spawnSync('cp', ['-R', HOOKS, join(copy, 'gate', 'hooks')]);
    symlinkSync(join(copy, 'gate', 'hooks', 'pre-commit'), join(dir, '.git', 'hooks', 'pre-commit'));
    writeFileSync(join(dir, 'a.js'), 'x\n');
    git(dir, 'add', '.');
    const r = spawnSync('git', [...ID, 'commit', '-q', '-m', 'x'], { cwd: dir, encoding: 'utf8', timeout: 20000, env: { ...process.env, HARNESS_DIR: ROOT } });
    assert.equal(r.error, undefined, 'the hook did not loop until the timeout');
    assert.equal(r.status, 0, r.stderr);
  });
  test('a repo hook that only mentions the scan script still runs after it', () => {
    const dir = newRepo('hook-mention');
    const local = join(dir, '.git', 'hooks', 'pre-commit.local');
    writeFileSync(local, '#!/bin/sh\n# runs after key-scan-hook.sh\nexit 3\n');
    chmodSync(local, 0o755);
    writeFileSync(join(dir, 'a.js'), 'x\n');
    git(dir, 'add', '.');
    assert.equal(commit(dir).status, 1, 'the repo hook still decides');
  });
  test('a Node warning before the result does not stop a clean commit', () => {
    const dir = newRepo('hook-warning');
    const warn = join(tmp, 'warn.cjs');
    writeFileSync(warn, 'console.error("(node:1) Warning: a made-up warning");\n');
    writeFileSync(join(dir, 'a.js'), 'x\n');
    git(dir, 'add', '.');
    const r = commit(dir, { NODE_OPTIONS: `--require ${warn}` });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /made-up warning/);
  });
  test('pre-merge-commit stops a merge that brings a key in', () => {
    const dir = newRepo('merge');
    git(dir, 'switch', '-q', '-c', 'side');
    writeFileSync(join(dir, 'k.js'), `const k = "${STRIPE}";\n`);
    commitAll(dir, 'key on side');
    git(dir, 'switch', '-q', 'main');
    writeFileSync(join(dir, 'other.js'), 'x\n');
    commitAll(dir, 'main moves');
    const r = hooked(dir, ['merge', '-q', '--no-edit', 'side']);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /k\.js:1: stripe secret key/);
    assert.match(r.stderr, /Merge stopped by the key scan/);
  });
  test('pre-push stops a push that carries a key, also one that came in by cherry-pick, and hands the pushed refs to the repo\'s own hook', () => {
    const dir = newRepo('pusher');
    const remote = join(tmp, 'remote.git');
    assert.equal(git(tmp, 'init', '-q', '--bare', remote).status, 0);
    git(dir, 'remote', 'add', 'origin', remote);
    const own = join(dir, '.git', 'hooks', 'pre-push');
    writeFileSync(own, '#!/bin/sh\necho "own pre-push saw: $(cat | wc -l | tr -d " ") ref(s)" >&2\n');
    chmodSync(own, 0o755);
    const first = hooked(dir, ['push', '-q', 'origin', 'main']);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stderr, /key-scan: clean/);
    assert.match(first.stderr, /own pre-push saw: 1 ref\(s\)/);

    git(dir, 'switch', '-q', '-c', 'side');
    writeFileSync(join(dir, 'k.js'), `const k = "${STRIPE}";\n`);
    commitAll(dir, 'key on side');
    const picked = sha(dir);
    git(dir, 'switch', '-q', 'main');
    assert.equal(hooked(dir, ['cherry-pick', picked]).status, 0, 'no commit hook runs for a cherry-pick');
    const r = hooked(dir, ['push', '-q', 'origin', 'main']);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /k\.js:1: stripe secret key/);
    assert.match(r.stderr, /Push stopped by the key scan/);
    assert.equal(git(dir, 'ls-remote', 'origin', 'main').stdout.slice(0, 40), sha(dir, 'HEAD~1'), 'the remote did not move');
  });
});
