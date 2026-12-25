// Key scan: stops a secret before it is committed or pushed. It reads only what a change adds, never the whole tree.
//   node gate/key-scan.mjs                   the staged changes (what `git commit` or a merge is about to record); gate/hooks/pre-commit and pre-merge-commit run this
//   node gate/key-scan.mjs --push [remote]   the commits a `git push` is about to send (reads git's pre-push lines on stdin); gate/hooks/pre-push runs this
//   node gate/key-scan.mjs --range A..B      every commit B has that A does not, one by one, and what B adds as a whole (a PR: <base>..<head>)
//   node gate/key-scan.mjs --history [N]     every commit on every branch (or the last N of HEAD), added lines only
//   --json                                   the result as JSON
// It looks for the key shapes gate/leak-scan.mjs knows, a few more that only matter in source, and files that are
// secrets by name (.env, private keys, the steward's signing key).
// A file listed in .key-scan-allow is skipped, and every skipped file is named in the output. The list is read from git,
// never from the folder: the staged copy for a commit, the pushed commit for a push, and the base for --range, so an entry
// that a PR adds for itself does not hide that PR's own key from its reviewer. That file is a gate file (row 6).
// Exit 0 no findings, 1 findings, 2 could not run. The first line of output always starts "key-scan: "; the hooks treat
// silence as "could not run". Output never holds any part of a secret: the place, the kind and the length only.
// Limits: a key shape it does not know, a key split across lines, the message of a tag, a commit message at commit
// time (the push scan reads it), and a commit or push made with --no-verify.

import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { scanText } from './leak-scan.mjs';

const MORE = [
  ['github token', /\bgh[osur]_[A-Za-z0-9]{30,}/g],
  ['google oauth client secret', /\bGOCSPX-[A-Za-z0-9_-]{20,}/g],
  ['sendgrid key', /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g],
  ['npm token', /\bnpm_[A-Za-z0-9]{36}\b/g],
  ['supabase access token', /\bsbp_[a-f0-9]{40}\b/g],
  ['hugging face token', /\bhf_[A-Za-z0-9]{30,}/g],
  ['groq key', /\bgsk_[A-Za-z0-9]{40,}/g],
  ['xai key', /\bxai-[A-Za-z0-9]{40,}/g],
  ['roblox login cookie', /_\|WARNING:-DO-NOT-SHARE-THIS[^\s"'`]{20,}/g],
  ['pgp private key', /-{5}BEGIN PGP PRIVATE KEY BLOCK-{5}/g],
  ['aws secret access key', /\baws_?secret_?(?:access_?)?key["']?\s*[:=]\s*["']?[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+])/gi],
];
// Any address with a password in it: postgres, mysql, mongodb, redis, amqp, https and the rest.
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]{1,20}):\/\/[^:\s"'`/]*:([^@\s"'`]+)@([^\s"'`/:?]*)/gi;
// "host:port/@scope" reads as user:password. A "password" that is a port and a path or query, with a host after the @ that has no dot, or an IPv6 host, is that.
const PORT_PATH = /^\d+[/?#]/;
// Only web URLs get this. A database or broker URL with a port-like password is a password.
const looksLikePortPath = (m) => /^(?:https?|wss?)$/i.test(m[1]) && (/:\/\/\[/.test(m[0]) || (PORT_PATH.test(m[2]) && !m[3].includes('.')));
const DB_SCHEME = /^(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?)$/i;
// A sample password, a value read from the environment, or a database on this machine, is not a leak.
const SAMPLE_PASSWORD = /^(?:password|passwd|pass|postgres|mysql|root|admin|secret|changeme|example|test|dev|local|user|x{3,}|\*+|<[^>]*>|\[[^\]]*\]|\$\{[^}]*\}|\$\w+|\{\{[^}]*\}\}|%[\w-]+%|your[\w-]*)$/i;
const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|host\.docker\.internal)$/i;
const SECRET_FILE = [
  ['env file', /(^|\/)\.env([.-](?!example$|sample$|template$|defaults$|dist$)[\w.-]+)?$|(^|\/)\.envrc$|(^|\/)(?!example\.|sample\.|template\.)[\w.-]+\.env$/i],
  ['private key file', /\.(p12|pfx|keystore|jks)$|(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/i],
  ['pem file (check: may be a public certificate, not a key)', /\.pem$/i],
  ['key file (check: may be a Keynote file, not a key)', /(^|\/)[^/]*\.key$/i],
  ['credentials file', /(^|\/)(service[-_]?account[^/]*\.json|credentials\.json|\.netrc|\.pgpass)$/i],
];

/** Findings in added text: [{kind, where, chars}]. `where` is "<file>:<line>", `chars` the length of the match. No part of the match is kept. */
export function scanAdded(text, where) {
  // A UTF-16 file read as bytes has a NUL between letters. A snake_case name that starts with re_ is not a Resend key.
  const clean = String(text).replace(/\0/g, '').replace(/\bre_[a-z]+(?:_[a-z]+)+\b/g, 're-name');
  const chars = (masked) => Number(/\((\d+) chars\)$/.exec(masked)?.[1] ?? 0);
  // leak-scan.mjs calls a Google API key a note (a Firebase web key is public). In a commit it counts: a Gemini key has the same shape.
  const out = scanText(clean, where)
    .filter((f) => f.kind !== 'database url with password')
    .map((f) => ({ kind: f.kind.startsWith('google api key') ? 'google api key' : f.kind.startsWith('jwt with role') ? 'signed token with a role' : f.kind, where, chars: chars(f.masked) }));
  for (const [kind, re] of MORE) for (const m of clean.matchAll(re)) out.push({ kind, where, chars: m[0].length });
  for (const m of clean.matchAll(URL_PASSWORD)) {
    // A second @ in the host means the password itself holds an @, so the sample word is only its start.
    const quiet = !m[3].includes('@') && (SAMPLE_PASSWORD.test(m[2]) || LOCAL_HOST.test(m[3]));
    if (!quiet && !looksLikePortPath(m)) out.push({ kind: DB_SCHEME.test(m[1]) ? 'database url with password' : 'url with password', where, chars: m[0].length });
  }
  return out;
}

/** The kind of secret file a path is by its name, or null. */
// An example, sample or template copy holds no real secret, whatever comes before it (.env.local.example).
const SAMPLE_NAME = /\.(?:example|sample|template|dist|defaults)$/i;
export const secretFile = (path) => (SAMPLE_NAME.test(path) ? null : SECRET_FILE.find(([, re]) => re.test(path))?.[0] ?? null);

/** Added lines of a `git diff -U0` or `git log -p -U0 --format=commit %H`: [{commit, file, line, text}]. */
export function addedLines(diff) {
  const out = [];
  let commit = '';
  let file = '';
  let line = 0;
  let inHunk = false;
  for (const l of diff.split('\n')) {
    if (l.startsWith('commit ') && /^commit [0-9a-f]{40}$/.test(l)) { commit = l.slice(7, 14); inHunk = false; continue; }
    if (l.startsWith('diff --git ')) { inHunk = false; file = ''; continue; }
    if (!inHunk && l.startsWith('+++ ')) { file = l === '+++ /dev/null' ? '' : l.slice(4).replace(/\t$/, '').replace(/^"?b\//, '').replace(/"$/, ''); continue; }
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h) { line = Number(h[1]); inHunk = true; continue; }
    if (inHunk && l.startsWith('+')) out.push({ commit, file, line: line++, text: l.slice(1) });
  }
  return out;
}

/** The paths a .key-scan-allow text lists: one file per line, exactly as git names it. A line that starts with # is a comment. Folders are not read. */
export function readAllow(text) {
  return String(text ?? '').split('\n').map((l) => l.replace(/[ \t\r]+$/, '')).filter((l) => l && !l.startsWith('#'));
}
const allowed = (file, allow) => allow.includes(file);

/**
 * Scans added lines and added file names.
 * @param {{commit: string, file: string, line: number, text: string}[]} lines
 * @param {string[]} names paths a commit adds or changes
 * @param {string[]} allow file paths from .key-scan-allow
 * @returns {{findings: {kind: string, where: string, chars: number}[], skipped: number, skippedIn: string[]}}
 */
export function scanCommit(lines, names, allow = []) {
  const found = [];
  const skippedIn = new Map();
  const skip = (file, n) => skippedIn.set(file, (skippedIn.get(file) ?? 0) + n);
  // A file or folder name can itself hold a key. Then the name is a finding, and it is never printed.
  const HIDDEN = '(a file name that itself looks like a key, not shown)';
  const shown = (file) => (scanAdded(file, '').length ? HIDDEN : file);
  const at = (l) => `${l.commit ? `${l.commit} ` : ''}${shown(l.file)}${l.line ? `:${l.line}` : ''}`;
  for (const l of lines) {
    const hits = scanAdded(l.text, at(l));
    if (!hits.length) continue;
    if (allowed(l.file, allow)) skip(shown(l.file), hits.length);
    else found.push(...hits);
  }
  for (const n of [...new Set(names)]) {
    for (const hit of scanAdded(n, HIDDEN)) found.push({ ...hit, kind: `${hit.kind} in a file name` });
    const kind = secretFile(n);
    if (!kind) continue;
    if (allowed(n, allow)) skip(shown(n), 1);
    else found.push({ kind, where: shown(n), chars: 0 });
  }
  const seen = new Set();
  const key = (f) => `${f.kind}|${f.where}|${f.chars}`;
  const findings = found.filter((f) => (seen.has(key(f)) ? false : (seen.add(key(f)), true)));
  return { findings, skipped: [...skippedIn.values()].reduce((a, b) => a + b, 0), skippedIn: [...skippedIn].map(([file, n]) => `${file} (${n})`).sort() };
}

// The -c settings and the flags below switch off what a repo's own git config could use to hide lines from the scan:
// a text conversion or an outside diff program, other path prefixes, "no diff for the first commit", rename pairing.
const git = (cwd, args) => spawnSync('git', ['-C', cwd, '-c', 'core.quotepath=off', '-c', 'log.showRoot=true', '-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false', ...args], { encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024, timeout: 120_000, env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' } });
// --text: a file git calls binary (one NUL byte, UTF-16, a "-diff" attribute) is still read. T: a link that became a real file.
// --no-renames: a file moved off the skip list is read as a new file under its new name.
const DIFF = ['--text', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', '-U0', '--diff-filter=ACMRT'];
const NAMES = ['--name-only', '-z', '--no-renames', '--diff-filter=ACMRT'];
const MESSAGES = '--format=%H%x00%B%x01';
// Each commit's added lines, its file names and its message. A merge commit is read against its first parent,
// so a line typed into the merge itself is seen too.
const logRuns = (revs) => [
  ['log', '--diff-merges=first-parent', '-p', ...DIFF, '--format=commit %H', ...revs],
  ['log', '--diff-merges=first-parent', ...NAMES, '--format=', ...revs],
  ['log', MESSAGES, ...revs],
];
const diffRuns = (args) => [['diff', ...DIFF, ...args], ['diff', ...NAMES, ...args]];
/** Lines of commit messages, in the shape addedLines gives. */
const messageLines = (text) => text.split('\x01').flatMap((part) => {
  const [sha, body = ''] = part.replace(/^\n+/, '').split('\0');
  return /^[0-9a-f]{40,64}$/.test(sha) ? body.split('\n').map((t) => ({ commit: sha.slice(0, 7), file: 'commit message', line: 0, text: t })) : [];
});

export function render({ findings, skipped, skippedIn, folders = [], allowChanged = false }, what) {
  const lines = [];
  if (!findings.length) lines.push(skipped ? `key-scan: no findings, but ${skipped} match(es) were skipped by .key-scan-allow (${what})` : `key-scan: clean (${what})`);
  else {
    lines.push(`key-scan: ${findings.length} finding(s) in ${what}. No part of a value is printed: each line is the place, the kind and the length.`);
    for (const f of findings) lines.push(`  ${f.where}: ${f.kind}${f.chars ? ` (${f.chars} chars)` : ''}`);
    lines.push('Take the secret out of the file and read it from the environment. If it was ever pushed or shared, it has to be replaced with a new one: taking it out of the code does not undo that.');
    lines.push('A sample that only looks like a key: list its file in .key-scan-allow (that makes the PR risky, row 6, so the senior reviewer sees it).');
  }
  for (const f of skippedIn) lines.push(`  skipped by .key-scan-allow: ${f}`);
  for (const f of folders) lines.push(`  note: .key-scan-allow lists a folder (${f}). Folders are not read: list each file.`);
  if (allowChanged) lines.push('  note: this change edits .key-scan-allow. A PR review reads the list from the base, so a new entry is seen there.');
  return lines.join('\n');
}

export function main(argv, { cwd = process.cwd(), out = console.log, err = console.error, stdin = null } = {}) {
  const json = argv.includes('--json');
  const ri = argv.indexOf('--range');
  const hi = argv.indexOf('--history');
  const top = git(cwd, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0) { err(`key-scan: could not run: ${cwd} is not a git folder`); return 2; }
  const root = top.stdout.trim();
  const fail = (r) => { err(`key-scan: could not run: ${(r.stderr || r.error?.message || 'git failed').trim().split('\n')[0]}`); return 2; };
  const jobs = []; // each: the git reads to make, and where its skip list comes from
  let what;
  if (ri >= 0) {
    const m = /^(.+?)\.{2,3}(.+)$/.exec(argv[ri + 1] ?? '');
    if (!m) { err('key-scan: could not run: --range needs <base>..<head>'); return 2; }
    const base = git(root, ['merge-base', m[1], m[2]]);
    if (base.status !== 0 || !base.stdout.trim()) return fail(base.status !== 0 ? base : { stderr: `no common commit for ${m[1]} and ${m[2]}` });
    // Each commit on its own (a key added and then removed is still in the history), and the branch as a whole.
    jobs.push({ runs: [...logRuns([`${m[1]}..${m[2]}`]), ...diffRuns([`${m[1]}...${m[2]}`])], allowFrom: `${base.stdout.trim()}:.key-scan-allow` });
    what = `${m[1]}..${m[2]}`;
  } else if (argv.includes('--push')) {
    // git's pre-push lines: "<local ref> <local sha> <remote ref> <remote sha>". The local ref can hold spaces, so read from the right.
    const name = argv[argv.indexOf('--push') + 1];
    const remotes = name && !name.startsWith('--') ? `--remotes=${name}` : '--remotes';
    let count = 0;
    for (const l of String(stdin ?? readFileSync(0, 'utf8')).split('\n').map((x) => x.trim()).filter(Boolean)) {
      const m = /^(.*) ([0-9a-f]{40,64}) (\S+) ([0-9a-f]{40,64})$/.exec(l);
      if (!m) { err('key-scan: could not run: a line of what git is pushing could not be read'); return 2; }
      const [, , local, , remote] = m;
      if (/^0+$/.test(local)) continue; // a delete pushes no commit
      if (git(root, ['cat-file', '-e', `${local}^{commit}`]).status !== 0) { err('key-scan: could not run: a pushed tag or ref does not point at a commit, so it cannot be scanned'); return 2; }
      count++;
      // A branch the remote has: its new commits. A new branch: every commit this remote does not have yet.
      const known = !/^0+$/.test(remote) && git(root, ['cat-file', '-e', `${remote}^{commit}`]).status === 0;
      const runs = known ? [...logRuns([`${remote}..${local}`]), ...diffRuns([`${remote}...${local}`])] : logRuns([local, '--not', remotes]);
      jobs.push({ runs, allowFrom: `${local}:.key-scan-allow` });
    }
    what = `the ${count} branch(es) being pushed`;
  } else if (hi >= 0) {
    const n = /^\d+$/.test(argv[hi + 1] ?? '') ? argv[hi + 1] : null;
    jobs.push({ runs: logRuns(n ? ['-n', n] : ['--all']), allowFrom: 'HEAD:.key-scan-allow' });
    what = n ? `the last ${n} commit(s)` : 'every commit on every branch';
  } else {
    jobs.push({ runs: diffRuns(['--cached']), allowFrom: ':.key-scan-allow' });
    what = 'the staged changes';
  }
  const result = { findings: [], skipped: 0, skippedIn: [], folders: [], allowChanged: false };
  const seen = new Set();
  for (const job of jobs) {
    const lines = [];
    const names = [];
    for (const args of job.runs) {
      const r = git(root, args);
      if (r.status !== 0 || r.error) return fail(r);
      // Loops, not push(...list): a long history has more lines than one call can take.
      if (args.includes('--name-only')) { for (const n of r.stdout.split(/[\0\n]/)) if (n) names.push(n); }
      else if (args.includes(MESSAGES)) { for (const l of messageLines(r.stdout)) lines.push(l); }
      else for (const l of addedLines(r.stdout)) lines.push(l);
    }
    // The list comes from git (the staged copy, the pushed commit or the base), never from the folder: an untracked list would be in no commit.
    const listed = git(root, ['show', job.allowFrom]);
    const entries = listed.status === 0 ? readAllow(listed.stdout) : [];
    const scanned = scanCommit(lines, names, entries);
    // A range is read twice (each commit, then as a whole): a line both readings found is listed once, with its commit.
    const place = (w) => w.replace(/^[0-9a-f]{7} /, '');
    for (const f of scanned.findings) {
      if (f.where === place(f.where) && scanned.findings.some((g) => g !== f && g.kind === f.kind && place(g.where) === f.where)) continue;
      const key = `${f.kind}|${f.where}|${f.chars}`;
      if (!seen.has(key)) { seen.add(key); result.findings.push(f); }
    }
    result.skipped += scanned.skipped;
    for (const x of scanned.skippedIn) if (!result.skippedIn.includes(x)) result.skippedIn.push(x);
    for (const x of entries.filter((e) => e.endsWith('/'))) if (!result.folders.includes(x)) result.folders.push(x);
    result.allowChanged ||= names.includes('.key-scan-allow');
  }
  out(json ? JSON.stringify({ what, ...result }) : render(result, what));
  return result.findings.length ? 1 : 0;
}

// Run as a script, also when the harness folder is reached through a link (compare the real paths).
const asScript = () => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};
if (process.argv[1] && asScript()) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`key-scan: could not run: ${String(e?.message ?? e).split('\n')[0]}`);
    process.exitCode = 2;
  }
}
