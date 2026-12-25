#!/usr/bin/env node
// PreToolUse hook on Bash: turns four CLAUDE.md rules into walls.
//   1. `git push` goes only to `origin` (a named remote, a URL, or the branch's default push remote).
//   2. `gh pr ...` and `gh repo ...` name the repo (-R/--repo) and it is the owner/repo of the folder's origin.
//   3. `gh pr merge` runs only when `cos.mjs pr-check` passes: checks green, a named reviewer (Opus or Gemini Pro for
//      large diffs), a senior review by the other model family for a risky diff, Asked vs delivered with a scope pass,
//      a Security audit line, and no open owner questions on a public base. HARNESS_OWNER_REVIEW=1 on that one merge
//      command, set by the hub after the owner's typed answer, lets a risky PR merge on a strong review by the
//      builder's own family when the other family is out; the PR body then needs its "Owner override:" line and the
//      request log its "owed" line.
//   4. `vercel` never creates a project (the owner does) and never goes to production without the owner's go-ahead
//      (HARNESS_OWNER_GO_LIVE=1 on that one command, set by the hub after the owner says yes in chat). For a real-data
//      project that is not live yet, the flag is accepted only when `cos.mjs ready <project>` passes; live projects are report only.
//   5. Commands that upgrade a plan, add billing or create a paid resource on a service the projects use (vercel, GitHub
//      billing) need HARNESS_OWNER_SPEND=1 on that one command, set by the hub after the owner says yes in chat.
//   6. `git push` (git aliases read first) or a `gh api` write (merges, refs, contents, GraphQL ref and commit mutations) to a
//      branch projects.json declares public needs HARNESS_OWNER_PUSH=1 on that one command, set the same way; `gh api` calls
//      that merge a PR, and GraphQL the wall can't read, are refused, so every PR merge goes through rule 3.
//   7. `vercel curl` is refused for every session: it auto-creates a deployment-protection bypass secret on the project.
// Any error of its own lets the command through (exit 0, no output), so a bug here never blocks all Bash.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { goLiveBlockMessage, goLiveVerdict, projectForFolder } from './ready.mjs';

const HARNESS = dirname(fileURLToPath(import.meta.url));

// cos.mjs is loaded inside try/catch so a failure there can only break the go-live check (which then fails closed), never every wall.
let loadRegistry = null;
let registryLoadError = null;
try {
  ({ loadRegistry } = await import('./cos.mjs'));
} catch (e) {
  registryLoadError = e;
}
const registryError = (e) => `${REGISTRY_UNREADABLE} (${String(e?.message ?? e).replace(/\s+/g, ' ').trim().slice(0, 200)})`;
const REGISTRY_UNREADABLE = 'the registry could not be read, so the harness cannot tell whether this project is ready: fix projects.json';

export const OPEN = '(';
export const CLOSE = ')';

const HEREDOC = /^<<(-?)[ \t]*(['"]?)([A-Za-z0-9_.-]+)\2/;

/** At a `<<`, the heredoc it starts ({delim, strip, end: index past the delimiter word}), or null. */
function heredocAt(src, i) {
  if (src[i + 2] === '<' || src[i - 1] === '<') return null;
  const m = src.slice(i, i + 200).match(HEREDOC);
  return m ? { delim: m[3], strip: m[1] === '-', end: i + m[0].length } : null;
}

/** From the newline at `nl`, skips the bodies of the pending heredocs; returns the newline that ends the last one. */
function skipBodies(src, nl, pending) {
  let i = nl;
  for (const { delim, strip } of pending.splice(0)) {
    while (i < src.length) {
      const next = src.indexOf('\n', i + 1);
      const line = src.slice(i + 1, next < 0 ? src.length : next);
      i = next < 0 ? src.length : next;
      if ((strip ? line.replace(/^\t+/, '') : line) === delim) break;
    }
  }
  return i;
}

/** Index just past the `)` that closes the `$(` whose `(` is at `at`. Skips quoted text and heredoc bodies. */
function closeParen(src, at) {
  let depth = 0;
  const pending = [];
  for (let i = at; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') i++;
    else if (c === "'") {
      const j = src.indexOf("'", i + 1);
      i = j < 0 ? src.length : j;
    } else if (c === '"') {
      for (i++; i < src.length && src[i] !== '"'; i++) if (src[i] === '\\') i++;
    } else if (c === '<' && src[i + 1] === '<') {
      const h = heredocAt(src, i);
      if (h) {
        pending.push(h);
        i = h.end - 1;
      } else i += 2;
    } else if (c === '\n' && pending.length) i = skipBodies(src, i, pending);
    else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i + 1;
  }
  return src.length;
}

/** Index of the backtick that closes the one at `at`. */
function closeTick(src, at) {
  for (let i = at + 1; i < src.length; i++) {
    if (src[i] === '\\') i++;
    else if (src[i] === '`') return i;
  }
  return src.length;
}

/**
 * Splits a shell command into simple commands, each a list of words, with quotes removed.
 * Separators: && || ; | & newline. A subshell `( ... )` comes out as [OPEN], its commands, [CLOSE];
 * so does a `$( ... )` or backtick substitution, even inside double quotes. Heredoc bodies are
 * text, not commands, and are skipped. Best effort: no globbing.
 * @returns {string[][]}
 */
export function splitCommands(src) {
  const cmds = [];
  const subs = [];
  const heredocs = [];
  let words = [];
  let word = '';
  let inWord = false;
  const endWord = () => {
    if (inWord) words.push(word);
    word = '';
    inWord = false;
  };
  const endCmd = () => {
    endWord();
    if (words.length) cmds.push(words);
    words = [];
    for (const inner of subs.splice(0)) cmds.push([OPEN], ...splitCommands(inner), [CLOSE]);
  };
  const substitution = (i) => {
    const end = src[i] === '`' ? closeTick(src, i) : closeParen(src, i + 1);
    subs.push(src[i] === '`' ? src.slice(i + 1, end) : src.slice(i + 2, end - 1));
    word += src.slice(i, end + (src[i] === '`' ? 1 : 0));
    inWord = true;
    return src[i] === '`' ? end : end - 1;
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === "'") {
      const j = src.indexOf("'", i + 1);
      word += j < 0 ? src.slice(i + 1) : src.slice(i + 1, j);
      inWord = true;
      i = j < 0 ? src.length : j;
    } else if (c === '"') {
      inWord = true;
      for (i++; i < src.length && src[i] !== '"'; i++) {
        if (src[i] === '`' || (src[i] === '$' && src[i + 1] === '(')) {
          i = substitution(i);
          continue;
        }
        if (src[i] === '\\' && i + 1 < src.length && '"\\$`\n'.includes(src[i + 1])) i++;
        word += src[i];
      }
    } else if (c === '`') i = substitution(i);
    else if (c === '$' && (src[i + 1] === "'" || src[i + 1] === '"')) continue;
    else if (c === '$' && src[i + 1] === '(' && src[i + 2] === '(') {
      const end = closeParen(src, i + 1);
      word += src.slice(i, end);
      inWord = true;
      i = end - 1;
    } else if (c === '$' && src[i + 1] === '(') i = substitution(i);
    else if (c === '\\') {
      if (src[i + 1] !== '\n') {
        word += src[i + 1] ?? '';
        inWord = true;
      }
      i++;
    } else if (c === '#' && !inWord) {
      while (i < src.length && src[i] !== '\n') i++;
      endCmd();
    } else if (c === '<' && src[i + 1] === '<' && heredocAt(src, i)) {
      endWord();
      const h = heredocAt(src, i);
      heredocs.push(h);
      i = h.end - 1;
    } else if ((c === '>' || c === '<') && src[i + 1] !== '(') {
      // A redirection ends the word (`vercel>log`) and its target is not part of the command.
      if (inWord && /^\d+$/.test(word)) {
        word = '';
        inWord = false;
      } else endWord();
      while ('<>&|'.includes(src[i + 1] ?? 'x')) i++;
      while (src[i + 1] === ' ' || src[i + 1] === '\t') i++;
      for (i++; i < src.length && !' \t\n;&|()<>'.includes(src[i]); i++) {
        if (src[i] === '\\') i++;
        else if (src[i] === '`' || (src[i] === '$' && src[i + 1] === '(')) i = substitution(i);
        else if (src[i] === '"') {
          for (i++; i < src.length && src[i] !== '"'; i++) {
            if (src[i] === '\\') i++;
            else if (src[i] === '`' || (src[i] === '$' && src[i + 1] === '(')) i = substitution(i);
          }
        } else if (src[i] === "'") i = src.indexOf("'", i + 1) < 0 ? src.length : src.indexOf("'", i + 1);
      }
      word = '';
      inWord = false;
      i--;
    } else if (c === '\n') {
      endCmd();
      if (heredocs.length) i = skipBodies(src, i, heredocs);
    } else if (' \t'.includes(c)) endWord();
    else if (c === '(' || c === ')') {
      endCmd();
      cmds.push([c === '(' ? OPEN : CLOSE]);
    } else if (';&|\n'.includes(c)) endCmd();
    else {
      word += c;
      inWord = true;
    }
  }
  endCmd();
  return cmds;
}

const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
// Prefix commands that run the rest of the line, with the options of theirs that take a value.
const WRAPPERS = {
  command: [],
  builtin: [],
  exec: ['-a'],
  time: [],
  nohup: [],
  env: ['-u', '--unset', '-C', '--chdir', '-S', '--split-string'],
  sudo: ['-u', '--user', '-g', '--group', '-U', '--other-user', '-C', '--close-from', '-D', '--chdir', '-h', '--host', '-p', '--prompt', '-r', '--role', '-t', '--type', '-T', '--command-timeout'],
  nice: ['-n', '--adjustment'],
  stdbuf: ['-i', '-o', '-e', '--input', '--output', '--error'],
  caffeinate: ['-t', '-w'],
  arch: ['-arch'],
  script: ['-t'],
  flock: ['-w', '-E'],
  watch: ['-n', '-d'],
  unbuffer: [],
  doas: ['-u', '-C'],
  noglob: [],
  nocorrect: [],
  corepack: [],
  busybox: [],
  'cross-env': [],
  dotenv: ['-e', '-p', '--path', '-c'],
  'env-cmd': ['-f', '-e'],
  xargs: ['-I', '-J', '-L', '-n', '-P', '-R', '-s', '-S', '-d', '-E', '-a'],
  parallel: ['-I', '-j', '-n', '-P', '-S', '-a'],
  timeout: ['-s', '--signal', '-k', '--kill-after'],
};
// Shell syntax that can stand before the command it runs: `if x; then vercel ...; fi`, `{ vercel ...; }`, `! vercel ...`.
const SHELL_WORDS = new Set(['{', '}', '!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'fi', 'done']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'csh', 'tcsh', 'fish']);
const REMOTE_CONFIG = /^(remote\.|url\.|branch\.[^=]*\.(remote|pushremote)=)/i;

/** Drops `FOO=1`, `env`, `sudo`, `timeout 30` and similar prefixes. Returns {env, words}; xargs is true when xargs or parallel adds arguments the wall can't see. */
function unwrap(words) {
  const env = {};
  let chdir = null;
  let inner = null;
  let xargs = false;
  let i = 0;
  while (i < words.length) {
    const w = words[i];
    if (ENV_ASSIGN.test(w)) {
      env[w.slice(0, w.indexOf('='))] = w.slice(w.indexOf('=') + 1);
      i++;
      continue;
    }
    if (SHELL_WORDS.has(w)) {
      i++;
      continue;
    }
    if (basename(w) === 'node') {
      // `node [options] .../queue.mjs run [--] cmd`: the command after it is what runs.
      let j = i + 1;
      while (j < i + 7 && j < words.length && !(/(^|\/)queue\.mjs$/.test(words[j]) && words[j + 1] === 'run')) j++;
      if (j < i + 7 && j < words.length) {
        i = words[j + 2] === '--' ? j + 3 : j + 2;
        continue;
      }
    }
    const valued = WRAPPERS[basename(w)];
    if (!valued) break;
    if (['xargs', 'parallel'].includes(basename(w))) xargs = true;
    for (i++; i < words.length && words[i].startsWith('-'); i++) {
      const isEnvSudo = ['env', 'sudo'].includes(basename(w));
      const attached = words[i].match(/^--chdir=(.*)$/) ?? (isEnvSudo ? words[i].match(/^-[CD](.+)$/) : null);
      if (attached && isEnvSudo) chdir = attached[1];
      if (['script', 'flock'].includes(basename(w)) && words[i] === '-c') {
        inner = words[++i] ?? null;
        continue;
      }
      if (!valued.includes(words[i])) continue;
      if (['env', 'sudo'].includes(basename(w)) && ['-C', '--chdir', '-D'].includes(words[i]) && !(basename(w) === 'sudo' && words[i] === '-C')) chdir = words[i + 1] ?? '';
      i++;
    }
    if (['timeout', 'script', 'flock'].includes(basename(w))) i++;
    if (basename(w) === 'flock' && words[i] === '-c') {
      inner = words[i + 1] ?? null;
      i += 2;
    }
  }
  return { env, words: words.slice(i), chdir, inner, xargs };
}

/** `owner/repo` (lowercase) from `[HOST/]OWNER/REPO`, a github URL or an scp-style remote; null otherwise. */
export function repoOf(s) {
  const t = String(s ?? '').trim().replace(/\.git\/?$/, '').replace(/\/$/, '');
  const url = t.match(/github\.com[:/]+([^/\s]+)\/([^/\s#?]+)/i);
  if (url) return `${url[1]}/${url[2]}`.toLowerCase();
  const bare = t.match(/^(?:[\w.-]+\/)?([\w.-]+)\/([\w.-]+)$/);
  if (bare && !t.includes(':')) return `${bare[1]}/${bare[2]}`.toLowerCase();
  return null;
}

const looksLikeUrl = (s) => /^[a-z][a-z0-9+.-]*:\/\//i.test(s) || /^[^/\s]+@[^:\s]+:/.test(s) || /^file:/.test(s) || s.startsWith('/') || s.startsWith('.') || s.startsWith('~');

function git(cwd, args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 5000 });
  return r.status === 0 ? r.stdout.trim() : null;
}

const FRESH_FIX = (b) => `Fix: \`git switch ${b} && git fetch origin && git merge --ff-only origin/${b}\`, then check that \`git rev-parse HEAD origin/${b}\` prints the same commit twice, and run the deploy again.`;

/**
 * Is the checkout a production deploy would build from exactly origin's default branch? Fetches first.
 * @returns {{ok: true} | {problem: string} | null} null when there is no git repo or no origin to compare with
 */
export function checkDeployFreshness(dir) {
  // One verdict per folder per hook call: two deploys on one line must not each pay for a fetch.
  if (freshnessCache.has(dir)) return freshnessCache.get(dir);
  const v = freshnessOf(dir);
  freshnessCache.set(dir, v);
  return v;
}
const freshnessCache = new Map();

// Git with the hook's own environment cleaned: no GIT_DIR or GIT_WORK_TREE from outside, no index rewrite, no prompts, no waiting on an ssh host-key question.
const cleanGitEnv = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))), GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o ConnectTimeout=10' });
const runGit = (top, args, cap = 5000) => {
  const timeout = Math.min(cap, vercelDeadline - Date.now());
  if (timeout < 1000) return { status: null, stdout: '', stderr: 'the hook time budget ran out', budget: true };
  return spawnSync('git', ['-C', top, ...args], { encoding: 'utf8', timeout, env: cleanGitEnv() });
};

const hasGitMarker = (d) => {
  for (let at = resolve(d); ; at = dirname(at)) {
    if (existsSync(join(at, '.git'))) return true;
    if (dirname(at) === at) return false;
  }
};

function freshnessOf(dir) {
  const fail = (what, reason) => ({ problem: `${what} failed in ${dir} (${String(reason || 'no reason given').replace(/\s+/g, ' ').trim().slice(0, 160)}), so the wall can't tell whether this copy is current. It refuses rather than guess. Get online or fix the repo, run \`git fetch origin && git merge --ff-only origin/<default branch>\`, then deploy again.` });
  const out = (r) => (r.status === 0 ? r.stdout.trim() : null);
  const toplevel = (d) => {
    const r = runGit(d, ['rev-parse', '--show-toplevel']);
    return r.status === 0 ? r.stdout.trim() : r;
  };
  let top = toplevel(dir);
  if (typeof top !== 'string') {
    // Only a folder with no .git anywhere above it counts as "no repo": a broken .git or a timeout must not switch the check off.
    return hasGitMarker(dir) ? fail('`git rev-parse`', top.stderr || top.error?.message) : null;
  }
  // A repo with no origin (even a nested `git init`) has nothing to compare with: the enclosing repo, if any, is the one checked.
  for (;;) {
    const remoteUrl = runGit(top, ['remote', 'get-url', 'origin']);
    if (remoteUrl.status === 0) break;
    const remotes = runGit(top, ['remote']);
    if (remoteUrl.budget || remotes.status !== 0) return fail('`git remote get-url origin`', remoteUrl.stderr || remotes.stderr);
    if (remotes.stdout.split('\n').includes('origin')) return fail('`git remote get-url origin`', remoteUrl.stderr);
    const up = toplevel(dirname(top));
    if (typeof up !== 'string') return up.budget ? fail('`git rev-parse`', up.stderr) : null;
    top = up;
  }
  const fetched = runGit(top, ['fetch', '--quiet', '--no-recurse-submodules', 'origin'], 20_000);
  if (fetched.status !== 0) return fail('`git fetch origin`', fetched.stderr || fetched.error?.message);
  // Ask the remote for its default branch: the local origin/HEAD is never updated by fetch and can be edited.
  const ls = runGit(top, ['ls-remote', '--symref', 'origin', 'HEAD'], 20_000);
  const def = ls.status === 0 ? ls.stdout.match(/^ref: refs\/heads\/(\S+)\s+HEAD/m)?.[1] ?? null : null;
  if (!def) return fail('`git ls-remote --symref origin HEAD`', ls.stderr || 'origin names no default branch');
  const branch = out(runGit(top, ['symbolic-ref', '--quiet', '--short', 'HEAD']));
  if (branch !== def) return { problem: `${top} is on ${branch ? `branch "${branch}"` : 'a detached HEAD'}, not origin's default branch "${def}". ${FRESH_FIX(def)}` };
  // A folder git ignores (a build output with its own link) is not covered by the checkout's state.
  if (dir !== top && runGit(top, ['check-ignore', '-q', dir]).status === 0) return { problem: `${dir} is ignored by git, so its content is not what is on ${def}. Deploy from the repo's own folder: ${FRESH_FIX(def)}` };
  const status = runGit(top, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none', '--', '.', ':(exclude,glob)**/.vercel/**']);
  if (status.status !== 0) return fail('`git status`', status.stderr);
  if (status.stdout.trim()) return { problem: `${top} has uncommitted or untracked files, so what would go live is not what is on ${def}. Commit them through a PR or discard them, then ${FRESH_FIX(def)}` };
  const head = out(runGit(top, ['rev-parse', 'HEAD']));
  const remote = out(runGit(top, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${def}`]));
  if (!head || !remote) return { problem: `origin/${def} is missing in ${top} after the fetch. ${FRESH_FIX(def)}` };
  if (head === remote) return { ok: true };
  const behind = out(runGit(top, ['rev-list', '--count', `HEAD..${remote}`]));
  const ahead = out(runGit(top, ['rev-list', '--count', `${remote}..HEAD`]));
  return { problem: `${top} is not at origin/${def}: ${behind ?? '?'} commit(s) behind and ${ahead ?? '?'} ahead (HEAD ${head.slice(0, 9)}, origin/${def} ${remote.slice(0, 9)}). ${FRESH_FIX(def)}` };
}

/** The default deps: real git and the real pr-check. Tests swap pr-check through GH_BIN (cos-tools reads it). */
export const realDeps = {
  originUrl: (cwd) => git(cwd, ['remote', 'get-url', 'origin']),
  config: (cwd, key) => git(cwd, ['config', '--get', key]),
  linked: (dir) => existsSync(join(dir, '.vercel', 'project.json')),
  // Read-only: asks Vercel whether the owner's scope already has this project (name or id). Any failure counts as "no".
  projectExists: (name, scope) => {
    const timeout = vercelTimeLeft(20_000);
    if (!timeout) return false;
    const r = spawnSync(vercelBin(), ['project', 'inspect', name, ...(scope ? ['--scope', scope] : [])], { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] });
    return r.status === 0;
  },
  // Read-only GET of the project a linked folder points at. Returns null when it can't be read.
  vercelProject: (dir) => {
    let link;
    try {
      link = JSON.parse(readFileSync(join(dir, '.vercel', 'project.json'), 'utf8'));
    } catch {
      return null;
    }
    if (typeof link.projectId !== 'string' || !/^[\w-]+$/.test(link.projectId)) return null;
    const team = typeof link.orgId === 'string' && /^team_[\w-]+$/.test(link.orgId) ? `?teamId=${link.orgId}` : '';
    const key = `${link.projectId}${team}`;
    if (vercelLookups.has(key)) return vercelLookups.get(key);
    const timeout = vercelTimeLeft(15_000);
    if (!timeout) return null;
    const r = spawnSync(vercelBin(), ['api', `/v9/projects/${key}`], { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] });
    if (r.status !== 0) return null;
    try {
      const p = JSON.parse(r.stdout);
      const guards = (x) => PROTECTED_TYPES.has(x?.deploymentType);
      const project = { name: p.name ?? link.projectId, protected: guards(p.ssoProtection) || guards(p.passwordProtection), hasProduction: Boolean(p.targets?.production) };
      vercelLookups.set(key, project);
      return project;
    } catch {
      return null;
    }
  },
  deployFreshness: (dir) => checkDeployFreshness(dir),
  branch: (cwd) => git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
  branchExists: (cwd, name) => git(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`]) !== null,
  configAll: (cwd, key) => git(cwd, ['config', '--get-all', key])?.split('\n') ?? [],
  // The main checkout of a linked worktree, which may sit outside the folder the registry lists.
  mainCheckout: (cwd) => {
    const common = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    return common ? dirname(common) : null;
  },
  defaultBranch: (cwd) => git(cwd, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])?.replace(/^origin\//, '') ?? null,
  registry: () => {
    if (!loadRegistry) throw registryLoadError ?? new Error('registry loader missing');
    return loadRegistry(join(HARNESS, 'projects.json'));
  },
  prCheck: (ref, { ownerReview = false } = {}) => {
    const r = spawnSync(process.execPath, [join(HARNESS, 'cos.mjs'), 'pr-check', ref, ...(ownerReview ? ['--owner-review'] : [])], { encoding: 'utf8', timeout: 60_000 });
    return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}`, error: r.error?.message };
  },
  // null when no go-live rule applies, else {project, ok, lines} from `cos.mjs ready`'s own logic, or {error} when the registry can't be read.
  goLiveReady: (folder, args) => {
    try {
      if (!loadRegistry) throw registryLoadError ?? new Error('registry loader missing');
      return goLiveVerdict(loadRegistry(join(HARNESS, 'projects.json')), folder, undefined, args);
    } catch (e) {
      return { error: registryError(e) };
    }
  },
};

// Every value Vercel documents for Deployment Protection covers preview URLs. Anything else counts as unprotected.
const PROTECTED_TYPES = new Set(['all', 'preview', 'prod_deployment_urls_and_all_previews', 'all_except_custom_domains']);
// Vercel lookups share one time budget per hook call, kept well under the 45s hook timeout: a killed hook lets the command run.
let vercelDeadline = 0;
let vercelIdsNamed = false;
let lineSawOther = false;
let deployPrior = false;
let lineText = '';
const LINE_HAS_PLUMBING = /[`<>|]|\$[('"]|(?<!&)&(?!&)/;
const HARMLESS_BEFORE = new Set(['cd', 'pushd', 'popd', 'export', 'true', ':', 'set', 'unset']);
// A shell startup file can export the ids for every later command, where no one command shows them.
const rcNamesVercelIds = () => ['.zshenv', '.zshrc', '.zprofile', '.bashrc', '.bash_profile', '.profile'].some((f) => {
  try {
    return /VERCEL_(PROJECT|ORG)_ID/.test(readFileSync(join(homedir(), f), 'utf8'));
  } catch {
    return false;
  }
});
const vercelLookups = new Map();
const vercelTimeLeft = (cap) => {
  const left = Math.min(cap, vercelDeadline - Date.now());
  return left >= 1000 ? left : 0;
};
const vercelBin = () => process.env.VERCEL_BIN || (existsSync(join(homedir(), '.local', 'bin', 'vercel')) ? join(homedir(), '.local', 'bin', 'vercel') : 'vercel');

const expandHome = (p) => {
  const t = p.replace(/^(\$HOME|\$\{HOME\})(?=\/|$)/, '~');
  return t === '~' ? homedir() : t.startsWith('~/') ? join(homedir(), t.slice(2)) : t;
};

// ---- git push ----

const GIT_GLOBAL_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);
const PUSH_VALUE = new Set(['-o', '--push-option', '--receive-pack', '--exec']);

/** Returns a reason string when this `git ...` invocation pushes somewhere other than origin, else null. */
function checkGit(args, cwd, deps) {
  let dir = cwd;
  let override = null;
  let i = 0;
  for (; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('-')) break;
    if (a === '-C') dir = resolve(dir, expandHome(args[++i] ?? '.'));
    else if (a === '-c' && REMOTE_CONFIG.test(args[i + 1] ?? '')) override = args[++i];
    else if (GIT_GLOBAL_VALUE.has(a)) i++;
  }
  if (args[i] !== 'push') return null;
  if (override) return `\`git -c ${override} push\` changes where the push goes. Push only to origin as configured: \`git push origin <branch>\`.`;
  let remote = null;
  for (let j = i + 1; j < args.length; j++) {
    const a = args[j];
    if (a === '--') {
      remote ??= args[j + 1] ?? null;
      break;
    }
    if (a.startsWith('--repo=')) remote = a.slice(7);
    else if (a === '--repo') remote = args[++j] ?? null;
    else if (PUSH_VALUE.has(a)) j++;
    else if (!a.startsWith('-')) {
      remote ??= a;
      break;
    }
  }
  if (remote === null) {
    const b = deps.branch(dir);
    remote = (b && deps.config(dir, `branch.${b}.pushRemote`)) || deps.config(dir, 'remote.pushDefault') || (b && deps.config(dir, `branch.${b}.remote`)) || 'origin';
    if (remote === 'origin') return null;
    return `\`git push\` with no remote would push to "${remote}" (this branch's default push remote), not origin. Push only to origin: \`git push origin <branch>\`.`;
  }
  if (remote === 'origin') return null;
  if (looksLikeUrl(remote)) {
    const target = repoOf(remote);
    const origin = repoOf(deps.originUrl(dir));
    if (target && origin && target === origin) return null;
    return `\`git push ${remote}\` pushes to a URL, not to origin${origin ? ` (${origin})` : ''}. Push only to origin: \`git push origin <branch>\`.`;
  }
  return `\`git push ${remote}\` pushes to the "${remote}" remote. Push only to origin, never to another remote such as someone else's upstream: \`git push origin <branch>\`.`;
}

// ---- git aliases ----

// Builtins git runs before it looks for an alias of the same name; skipping them saves a `git config` call.
const GIT_BUILTINS = new Set(['add', 'branch', 'checkout', 'cherry-pick', 'clean', 'clone', 'commit', 'config', 'describe', 'diff', 'fetch', 'grep', 'init', 'log', 'ls-files', 'merge', 'mv', 'pull', 'push', 'rebase', 'remote', 'reset', 'restore', 'rev-parse', 'rm', 'send-pack', 'show', 'stash', 'status', 'switch', 'symbolic-ref', 'tag', 'worktree']);
const CONFIG_VALUE = new Set(['-f', '--file', '--blob', '--type', '--default', '--comment', '--value']);
const CONFIG_VERBS = new Set(['set', 'unset', 'get', 'list', 'edit', 'rename-section', 'remove-section', 'get-color', 'get-colorbool']);
const UNREADABLE_ALIAS = (sub) => `\`git ${sub}\` runs an alias set from a variable or substitution, which the wall can't read. Run the git command it stands for by its plain name.`;

/** Aliases set by `git config alias.x ...` earlier on the line, which `git config --get` can't see yet. null means unreadable. */
let lineAliases = new Map();

/**
 * Replaces a git alias with what it runs, as git does: `-c alias.x=...` first, then this line's `git config`, then the
 * repo's config. Returns {args}, {shell} for a `!` alias, or {refuse}.
 */
function expandAlias(args, dir, deps) {
  for (let hops = 0; hops < 10; hops++) {
    const inline = new Map();
    let i = 0;
    for (; i < args.length && args[i].startsWith('-'); i++) {
      const a = args[i];
      if (a === '-c') {
        const set = (args[++i] ?? '').match(/^alias\.([^=]+)=([\s\S]*)$/i);
        if (set) inline.set(set[1].toLowerCase(), set[2]);
      } else if (a === '--config-env' || a.startsWith('--config-env=')) {
        // The value comes from an environment variable.
        const key = (a === '--config-env' ? (args[++i] ?? '') : a.slice(13)).match(/^alias\.([^=]+)=/i);
        if (key) inline.set(key[1].toLowerCase(), null);
      } else if (GIT_GLOBAL_VALUE.has(a)) i++;
    }
    const sub = args[i];
    if (!sub || GIT_BUILTINS.has(sub)) return { args };
    const name = sub.toLowerCase();
    let value;
    if (inline.has(name)) value = inline.get(name);
    else if (lineAliases.has(name)) value = lineAliases.get(name);
    else value = deps.config(parseGit(args, dir).dir ?? dir, `alias.${name}`) ?? undefined;
    if (value === null) return { refuse: UNREADABLE_ALIAS(sub) };
    if (!value) return { args };
    // git appends the words after the alias to a `!` command, so they are checked with it.
    if (value.startsWith('!')) return { shell: [value.slice(1), ...args.slice(i + 1).map((w) => `'${w.replace(/'/g, `'\\''`)}'`)].join(' ') };
    const words = splitCommands(value)[0] ?? [];
    args = [...args.slice(0, i), ...words, ...args.slice(i + 1)];
  }
  return { args };
}

/** Records `git config [set] alias.x value` for later commands on the line. @returns {string | null} a refusal for a key the wall can't read */
function noteAliasConfig(rest) {
  const positionals = [];
  for (let j = 0; j < rest.length; j++) {
    if (CONFIG_VALUE.has(rest[j])) j++;
    else if (!rest[j].startsWith('-')) positionals.push(rest[j]);
  }
  if (CONFIG_VERBS.has(positionals[0])) positionals.shift();
  const [key, value] = positionals;
  if (key === undefined) return null;
  if (/[$`]/.test(key)) return "`git config` sets a key the wall can't read, so it may be an alias or a remote. Write the key out.";
  const alias = key.match(/^alias\.(.+)$/i);
  if (alias && value !== undefined) lineAliases.set(alias[1].toLowerCase(), /[$`]/.test(value) ? null : value);
  return null;
}

// ---- git push to a public branch ----

/** Skips git's global options. Returns the subcommand, its arguments, the folder it acts on and any `-c push.default`. */
function parseGit(args, cwd) {
  let dir = cwd;
  let pushDefault = null;
  const move = (to) => {
    dir = /[$`]/.test(expandHome(to)) || (dir === null && !/^[/~]/.test(expandHome(to))) ? null : resolve(dir ?? '/', expandHome(to));
  };
  let i = 0;
  for (; i < args.length && args[i].startsWith('-'); i++) {
    const a = args[i];
    if (a === '-C') move(args[++i] ?? '.');
    else if (a === '--git-dir') move(args[++i] ?? '.');
    else if (a.startsWith('--git-dir=')) move(a.slice(10));
    else if (a === '-c' && /^push\.default=/i.test(args[i + 1] ?? '')) pushDefault = args[++i].slice(13);
    else if (GIT_GLOBAL_VALUE.has(a)) i++;
  }
  return { sub: args[i], rest: args.slice(i + 1), dir, pushDefault };
}

/**
 * Which branches may be current after `git switch` / `git checkout` earlier on the same line. null means unknown.
 * `-b`/`-c`, `switch` and `checkout <an existing branch>` name the new branch for sure; any other bare `checkout x` may be a
 * file, so the old branch stays possible.
 */
function trackSwitch(args, cwd, deps, heads) {
  const { sub, rest, dir } = parseGit(args, cwd);
  if (dir === null || (sub !== 'switch' && sub !== 'checkout') || rest.includes('--')) return;
  const create = rest.findIndex((a) => ['-b', '-B', '-c', '-C', '--orphan', '--create', '--force-create'].includes(a));
  if (create >= 0) return void heads.set(dir, [rest[create + 1] ?? null]);
  const named = rest.filter((a) => a === '-' || !a.startsWith('-'));
  if (named.length !== 1) return;
  const to = named[0] === '-' || /[$`]/.test(named[0]) ? null : named[0];
  heads.set(dir, sub === 'switch' || (to && deps.branchExists(dir, to)) ? [to] : [...(heads.get(dir) ?? [deps.branch(dir)]), to]);
}

/**
 * The branches projects.json declares public for the repo in `dir`, or for `repo` (owner/repo) when it is named.
 * Every project's, when the folder or the named repo is unknown (null).
 */
function publicBranchesFor(dir, deps, repo) {
  let projects;
  try {
    projects = deps.registry();
  } catch {
    return { branches: ['main', 'master'], name: 'this repo (projects.json could not be read)' };
  }
  const origin = dir === null ? null : repoOf(deps.originUrl(dir));
  if (repo === null) dir = null;
  else if (repo !== undefined && repo !== origin) {
    const named = projects.filter((p) => p.repos.some((r) => repoOf(r) === repo));
    return { branches: [...new Set(named.flatMap((p) => p.public?.branches ?? ['main']))], name: named.map((p) => p.name).join(', ') };
  }
  let matches = projects;
  if (dir !== null) {
    const main = deps.mainCheckout(dir);
    const found = [projectForFolder(projects, dir), main && projectForFolder(projects, main), ...projects.filter((p) => origin && p.repos.some((r) => repoOf(r) === origin))];
    matches = [...new Set(found.filter(Boolean))];
  }
  // A project with no "public" block counts its default branch as public, as cos.mjs does.
  const branches = matches.flatMap((p) => p.public?.branches ?? [(dir && deps.defaultBranch(dir)) || 'main']);
  return { branches: [...new Set(branches)], name: repo === null ? 'a repo named by a variable' : dir === null ? 'a folder named by a variable' : matches.map((p) => p.name).join(', ') };
}

const PUSH_RULE = 'Push your own branch and open a PR instead: `git push origin HEAD:<your-branch>`, then `gh pr create`. Only the owner can approve a direct push: ask the owner in chat. The hub runs it after their go-ahead, with HARNESS_OWNER_PUSH=1 on that one command.';

const CURRENT_BRANCH_SUB = /^(\$\(|`)\s*git\s+(branch\s+--show-current|rev-parse\s+--abbrev-ref\s+HEAD|symbolic-ref\s+--short\s+HEAD)\s*(\)|`)$/;

/** @returns {string | null} why this `git push` may not run without the owner's go-ahead, or null */
function checkPublicPush(args, env, cwd, deps, heads) {
  if (env.HARNESS_OWNER_PUSH === '1') return null;
  const { sub, rest, dir, pushDefault } = parseGit(args, cwd);
  if (sub !== 'push') return null;
  const { branches, name } = publicBranchesFor(dir, deps);
  if (!branches.length) return null;

  const positionals = [];
  let repoFlag = false;
  let everything = null;
  let tagsOnly = false;
  let followTags = false;
  for (let j = 0; j < rest.length; j++) {
    const a = rest[j];
    if (a === '--') {
      positionals.push(...rest.slice(j + 1));
      break;
    }
    if (a === '--repo' || a.startsWith('--repo=')) {
      repoFlag = true;
      if (a === '--repo') j++;
    } else if (PUSH_VALUE.has(a)) j++;
    // git accepts any unambiguous prefix of a long option.
    else if (a.length > 3 && ['--all', '--mirror', '--branches'].some((o) => o.startsWith(a))) everything = a;
    else if (a === '--tags') tagsOnly = true;
    else if (a === '--follow-tags') followTags = true;
    else if (!a.startsWith('-')) positionals.push(a);
  }
  const deny = (what) => `\`git push\` ${what} (public in ${name}: ${branches.join(', ')}). ${PUSH_RULE}`;
  if (everything) return deny(`${everything} pushes every branch, public ones included`);
  if (dir !== null && deps.config(dir, 'remote.origin.mirror') === 'true') return deny('to a mirror remote pushes every branch, public ones included');

  const mode = pushDefault ?? (dir === null ? null : deps.config(dir, 'push.default'));
  const current = () => (dir === null ? [null] : (heads.get(dir) ?? [deps.branch(dir) ?? undefined]));
  const upstreamOf = (b) => (['upstream', 'tracking'].includes(mode) && dir !== null && b ? (deps.config(dir, `branch.${b}.merge`) ?? undefined) : undefined);
  let refspecs = repoFlag ? positionals : positionals.slice(1);
  const targets = [];
  if (!refspecs.length) {
    const configured = dir === null ? [] : deps.configAll(dir, 'remote.origin.push');
    if (configured.length) refspecs = configured;
    else if (!tagsOnly || followTags) {
      if (mode === 'matching') return deny('with push.default=matching pushes every matching branch');
      for (const b of current()) targets.push(b, upstreamOf(b));
    }
  }
  for (let j = 0; j < refspecs.length; j++) {
    if (refspecs[j] === 'tag') {
      j++;
      continue;
    }
    const spec = refspecs[j].replace(/^\+/, '');
    if (spec.startsWith('^')) continue;
    if (spec === ':') return deny('":" pushes every matching branch, public ones included');
    if (CURRENT_BRANCH_SUB.test(spec)) {
      targets.push(...current());
      continue;
    }
    const colon = spec.lastIndexOf(':');
    const dst = colon < 0 ? spec : spec.slice(colon + 1) || spec.slice(0, colon);
    if (dst === 'HEAD' || dst === '@' || CURRENT_BRANCH_SUB.test(dst)) targets.push(...current());
    else if (/[$`]|\{.*(,|\.\.).*\}/.test(dst)) return deny(`to "${dst}": the wall can't read that branch name, so write it out`);
    else targets.push(dst, colon < 0 ? upstreamOf(dst) : undefined);
  }
  for (const target of targets) {
    if (target === undefined) continue;
    if (target === null) return deny("with a branch the wall can't read: name the branch, as in `git push origin <your-branch>`");
    const branch = target.replace(/^(refs\/)?heads\//, '');
    const glob = new RegExp(`^${branch.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
    const hit = branches.find((b) => glob.test(b) || glob.test(`refs/heads/${b}`));
    if (hit) return deny(`to ${hit}, a public branch`);
  }
  return null;
}

// ---- gh pr / gh repo ----

// `gh repo` subcommands that don't act on the folder's repo: making a new one, listing, copying someone else's.
const REPO_FREE = new Set(['create', 'new', 'list', 'ls', 'clone', 'fork', 'gitignore', 'license', 'help']);
const MERGE_VALUE = new Set(['-b', '--body', '-F', '--body-file', '-t', '--subject', '-A', '--author-email', '--match-head-commit', '-R', '--repo']);
const PR_URL = /^https?:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/i;

/** Takes -R/--repo out of the arguments wherever it sits (gh accepts it before the subcommand too). */
function takeRepoFlag(args) {
  let repo = null;
  const rest = [];
  for (let j = 0; j < args.length; j++) {
    const a = args[j];
    if (a === '-R' || a === '--repo') repo = args[++j] ?? '';
    else if (a.startsWith('--repo=')) repo = a.slice(7);
    else if (/^-R[^-\s]*\/./.test(a)) repo = a.slice(2);
    else rest.push(a);
  }
  return { repo, rest };
}

/** @returns {string | null} a reason to block, or null */
function checkGh(all, env, cwd, deps, command) {
  const api = parseGhApi(takeRepoFlag(all).rest);
  const refused = api && (ghSpend(api, env) ?? ghApiMerge(api, cwd, command) ?? ghApiBranchWrite(api, takeRepoFlag(all).repo, env, cwd, deps, command));
  if (refused) return refused;
  const { repo: flagged, rest: args } = takeRepoFlag(all);
  const group = args[0];
  if (group !== 'pr' && group !== 'repo') return null;
  const sub = args[1];
  const help = (a) => a === '--help' || a === '-h';
  if (!sub || sub.startsWith('-') || sub === 'help' || help(args[2] ?? '') || (help(args.at(-1)) && !args.at(-2).startsWith('-'))) return null;
  if (group === 'repo' && REPO_FREE.has(sub)) return null;

  const rest = args.slice(2);
  // Most `gh repo` subcommands take the repo as an argument instead of -R. Every repo-shaped argument
  // must be the origin, since an option value (`--source x/y`) can name a repo too.
  const repoArgs = group === 'repo' ? rest.filter((a) => !a.startsWith('-') && repoOf(a)) : [];
  const url = rest.map((a) => a.match(PR_URL)).find(Boolean);
  const named = flagged ?? env.GH_REPO ?? url?.[1] ?? repoArgs[0] ?? null;
  // After `cd $X` the folder is unknown: trust the named repo, but a merge still goes through pr-check.
  const origin = cwd === null ? repoOf(named) : repoOf(deps.originUrl(cwd));
  if (cwd === null && !origin) return null;
  const cmd = `gh ${group} ${sub}`;
  if (!origin) return `\`${cmd}\` runs in ${cwd}, which has no GitHub origin remote, so its repo can't be checked. cd into the project's folder first and pass -R <owner/repo of its origin>.`;
  if (named === null) return `\`${cmd}\` names no repo. Pass ${group === 'repo' ? 'as its argument the repo' : '-R'} ${origin}, the owner/repo of this folder's origin; without it gh may pick another remote such as upstream.`;
  const other = [named, ...repoArgs].find((r) => repoOf(r) !== origin);
  if (other) return `\`${cmd}\` targets ${other}, but this folder's origin is ${origin}. Act only on your own repo: pass -R ${origin}, or cd into that repo's folder first.`;
  if (url && url[1].toLowerCase() !== origin) return `\`${cmd}\` names a PR in ${url[1]}, but this folder's origin is ${origin}.`;

  if (group === 'pr' && sub === 'merge') return checkMerge(rest, origin, url, deps, env);
  return null;
}

function checkMerge(rest, origin, url, deps, env = {}) {
  let number = url ? url[2] : null;
  for (let j = 0; j < rest.length && !number; j++) {
    const a = rest[j];
    if (MERGE_VALUE.has(a)) j++;
    else if (/^#?\d+$/.test(a)) number = a.replace('#', '');
    else if (!a.startsWith('-')) return `\`gh pr merge ${a}\`: name the PR by number so its checks can be read first.`;
  }
  if (!number) return '`gh pr merge` with no PR number: name the PR by number so its checks can be read first.';
  const ref = `${origin}#${number}`;
  // HARNESS_OWNER_REVIEW=1 is the owner's call to merge a risky PR without the other family's review (never on the steward's auto-merge).
  const ownerReview = env.HARNESS_OWNER_REVIEW === '1' && env.HARNESS_AUTOMERGE !== '1';
  const r = deps.prCheck(ref, { ownerReview });
  const out = (r.out ?? '').split('\n');
  if (env.HARNESS_AUTOMERGE === '1') return checkAutoMerge(rest, ref, r, out);
  if (r.code === 0 && /^pr-check \S+: PASS\b/.test(out[0] ?? '')) return null;
  // Only lines before the fenced PR text are check output; the PR body itself is untrusted.
  const fence = out.findIndex((l) => l.startsWith('--- BEGIN'));
  const failing = out.slice(1, fence < 0 ? undefined : fence).filter((l) => /^[\w-]+: FAIL\b/.test(l));
  const why = failing.length ? failing.join('; ') : r.error ? `pr-check did not finish (${r.error})` : out.join(' ').trim().slice(0, 300) || `pr-check exited ${r.code}`;
  return `\`gh pr merge\` blocked: ${ref} is not ready. pr-check says ${why}. Fix each FAIL line as it says, then run \`node ${join(HARNESS, 'cos.mjs')} pr-check ${ref}\` and merge once it shows PASS.`;
}

/**
 * The PR steward's own merge (`HARNESS_AUTOMERGE=1 gh pr merge N -R repo --squash --delete-branch --match-head-commit <sha>`).
 * Allowed only when pr-check says "auto-merge: pass - ELIGIBLE head=<sha>" (routine tier, private base, clean review of that
 * commit, every step passing) and the command is exactly that shape with the same sha. Anything else is denied.
 * A merge without HARNESS_AUTOMERGE is the hub's, after the owner's yes, and is checked as before.
 */
function checkAutoMerge(rest, ref, r, out) {
  const deny = (why) => `auto-merge of ${ref} blocked: ${why}. Only a routine PR into a private branch with a clean review of its latest commit may merge without the owner's yes; list this one for the owner instead.`;
  const flags = [];
  let match = null;
  for (let j = 0; j < rest.length; j++) {
    const a = rest[j];
    if (/^#?\d+$/.test(a)) continue;
    if (a === '--match-head-commit') match = rest[++j] ?? '';
    else if (a.startsWith('--match-head-commit=')) match = a.slice(20);
    else flags.push(a);
  }
  if (flags.length !== 2 || !flags.includes('--squash') || !flags.includes('--delete-branch')) return deny('the flags must be exactly --squash --delete-branch --match-head-commit <sha>');
  const fence = out.findIndex((l) => l.startsWith('--- BEGIN'));
  const head = out.slice(1, fence < 0 ? undefined : fence).map((l) => l.match(/^auto-merge: pass - ELIGIBLE head=([0-9a-f]{40})\b/)).find(Boolean);
  if (r.code !== 0 || !head) return deny(r.error ? `pr-check did not finish (${r.error})` : 'pr-check does not show "auto-merge: pass - ELIGIBLE"');
  if (match?.toLowerCase() !== head[1]) return deny('--match-head-commit must be the exact commit pr-check reviewed');
  return null;
}

// ---- vercel ----

// Options that take a value, so the value is not mistaken for the subcommand or the path.
const VERCEL_VALUE = new Set(['--cwd', '-A', '--local-config', '-Q', '--global-config', '-t', '--token', '-S', '--scope', '--team', '-T', '-e', '--env', '-b', '--build-env', '-m', '--meta', '--target', '--environment', '--regions', '-n', '--name', '-p', '--project', '--archive', '--delete-project-after', '-X', '--method', '-F', '-f', '--field', '--raw-field', '--input', '-H', '--header']);
const VERCEL_SUBCOMMANDS = new Set(['deploy', 'bisect', 'build', 'ci', 'curl', 'dev', 'httpstat', 'init', 'inspect', 'list', 'ls', 'promote', 'redeploy', 'remove', 'rm', 'rollback', 'rolling-release', 'templates', 'cache', 'deploy-hooks', 'env', 'environments', 'flags', 'git', 'link', 'microfrontends', 'open', 'project', 'projects', 'pull', 'alias', 'aliases', 'certs', 'cert', 'dns', 'domains', 'domain', 'redirects', 'routes', 'ai-gateway', 'blob', 'crons', 'daemons', 'global-config', 'sandbox', 'schedules', 'storage', 'vcr', 'activity', 'agent-runs', 'alerts', 'comments', 'drains', 'firewall', 'health', 'kms', 'logs', 'metrics', 'monitors', 'security', 'traces', 'webhooks', 'billing', 'buy', 'login', 'logout', 'organizations', 'organization', 'pricing', 'signup', 'switch', 'teams', 'team', 'telemetry', 'whoami', 'help', 'upgrade', 'install', 'integration', 'mcp', 'secrets', 'agent', 'api', 'changelog', 'connect', 'docs', 'doctor', 'dr', 'feedback', 'kb', 'setup', 'skills', 'tokens', 'token-pass', 'tokenpass', 'version', 'versions', 'ln', 'log', 'develop', 'i', 'ir', 'integration-resource', 'mf', 'rr', 'cron', 'daemon', 'drain', 'deploy-hook', 'edge-config', 'status-page', 'redirect', 'webhook', 'environment', 'target', 'targets']);
const VERCEL_ALIAS = { ln: 'link', rr: 'rolling-release', develop: 'dev', 'deploy-hook': 'deploy-hooks', domain: 'domains', aliases: 'alias', projects: 'project', team: 'teams', organization: 'organizations', ir: 'integration-resource' };
// Flags whose only job is to make a project.
const VERCEL_CREATES = new Set(['--create-if-missing', '--temporary', '--delete-project-after']);
const VERCEL_RUNNERS = new Set(['npx', 'bunx', 'pnpx', 'pnpm', 'yarn', 'npm', 'bun', 'npm-run-all', 'run-s', 'run-p', 'turbo', 'nx', 'lerna']);
const STRING_RUNNERS = new Set(['watch', 'tmux', 'concurrently', 'parallel', 'screen']);
// Package-manager verbs that handle `vercel` as a package, not as a program to run.
const RUNNER_NOT_RUN = new Set(['install', 'i', 'add', 'remove', 'rm', 'uninstall', 'update', 'up', 'upgrade', 'info', 'view', 'show', 'why', 'list', 'ls', 'init', 'publish', 'pack', 'link', 'unlink', 'audit', 'outdated', 'cache', 'config', 'set', 'get', 'search']);
// Runner options that take a value, so the value is not mistaken for the verb (`npm --loglevel info run x`).
const RUNNER_VALUE = new Set(['--loglevel', '--prefix', '-C', '--dir', '--cwd', '--filter', '-F', '--workspace', '-w', '--registry', '--cache', '--userconfig', '--script-shell', '-p', '--package', '-c', '--call', '--reporter', '--config']);
/** The package manager's own verb: the first word that is not an option or an option's value. */
const runnerVerb = (args) => {
  for (let j = 0; j < args.length; j++) {
    if (!args[j].startsWith('-')) return args[j];
    if (!args[j].includes('=') && RUNNER_VALUE.has(args[j])) j++;
  }
  return undefined;
};
const RUNNER_CHDIR = /^(-C|--dir|--prefix|--cwd|--filter|-F|--workspace|-w|--workspaces|-r|--recursive|-A|--all)(=|$)/;
const MONOREPO_TOOLS = new Set(['workspace', 'workspaces', 'turbo', 'nx', 'lerna', 'foreach']);
const isVercelBin = (w) => /^(vercel|vc)$/i.test(basename(w).replace(/@[^/]*$/, ''));

const VERCEL_NO_PROJECT = 'creating a Vercel project is the owner\'s step; the owner creates it and turns on Deployment Protection';

function parseVercel(args) {
  const out = { positionals: [], flags: new Map(), help: false };
  for (let j = 0; j < args.length; j++) {
    const a = args[j];
    if (a === '--') {
      out.positionals.push(...args.slice(j + 1));
      break;
    }
    if (!a.startsWith('-')) {
      out.positionals.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const key = eq > 0 ? a.slice(0, eq) : a;
    const value = eq > 0 ? a.slice(eq + 1) : VERCEL_VALUE.has(a) ? (args[++j] ?? '') : true;
    out.flags.set(key, value);
    if (['--help', '-h', '--version', '-v'].includes(key)) out.help = true;
  }
  return out;
}

/** @returns {string | null} a reason to block this `vercel ...` invocation, or null */
function checkVercel(args, env, dir, deps) {
  const p = parseVercel(args);
  if (p.help) return null;
  const flag = (...names) => names.map((n) => p.flags.get(n)).find((v) => v !== undefined);
  const first = p.positionals[0];
  const implicit = !first || !VERCEL_SUBCOMMANDS.has(first);
  const sub = implicit ? 'deploy' : (VERCEL_ALIAS[first] ?? first);
  const second = p.positionals[implicit ? 99 : 1];
  const goLive = env.HARNESS_OWNER_GO_LIVE === '1';
  // The flag is the owner's yes. For a real-data project that is not live yet it also needs `ready` to pass. Other projects are report only.
  const cwdFlag = flag('--cwd');
  const cwdBase = typeof cwdFlag === 'string' ? (dir === null ? (cwdFlag.startsWith('/') || cwdFlag.startsWith('~') ? resolve(expandHome(cwdFlag)) : null) : resolve(dir, expandHome(cwdFlag))) : dir;
  const readyGate = (folder, why, named = null) => {
    let v;
    try {
      v = folder || named ? deps.goLiveReady?.(folder, named) : null;
    } catch (e) {
      v = { error: registryError(e) };
    }
    if (v?.error) return `${why} was stopped: ${v.error}.`;
    return v && !v.ok ? goLiveBlockMessage(v, why) : null;
  };
  // A production deploy builds the working tree, so it must be exactly origin's default branch. Other production commands act on an existing deployment, not the checkout.
  const fresh = (folder) => {
    if (LINE_HAS_PLUMBING.test(lineText)) return '`vercel deploy` for production can\'t share a line with a pipe, a redirection, a background `&`, a command substitution or a dollar-quote string (these characters count even inside quotes): those can change the folder while the deploy reads it. Write the deploy as a plain `cd <folder> && HARNESS_OWNER_GO_LIVE=1 vercel deploy --prod`.';
    if (deployPrior) return '`vercel deploy` for production must be the only command on its line, apart from `cd` (a wrapper such as `sh -c` or `npm run` counts too: call vercel directly): an earlier command (a checkout, a merge, a file write) can change the folder after the wall checked it. Run those first, then run the deploy on its own.';
    if (p.flags.has('--prebuilt')) return '`vercel deploy --prebuilt --prod` uploads a build made earlier, possibly from another branch, so the wall can\'t tie it to this checkout. Deploy from source: `vercel deploy --prod` in an up-to-date checkout of the default branch.';
    const v = folder ? deps.deployFreshness?.(folder) : null;
    return v?.problem ? `\`vercel deploy\` for production was stopped: ${v.problem}` : null;
  };
  // The folder is the one the command runs in (--cwd honored). Every go-live command's arguments are scanned too: a deployment URL, domain or project name can name the project.
  const production = (why, folder = cwdBase) => (goLive ? readyGate(folder, `\`vercel ${why}\``, args) : `\`vercel ${why}\` puts a site on the public internet. Only the owner can approve that: ask the owner in chat. The hub runs it after their go-ahead, with HARNESS_OWNER_GO_LIVE=1 on that one command. A worker deploys a preview (no --prod) to a project the owner already made.`);

  if (sub === 'curl') return `\`vercel curl\` is refused for every session: it auto-creates a "Protection Bypass for Automation" secret on the project, which weakens the preview's login. Have the owner check the preview in their own browser, or use the Vercel MCP tools \`get_access_to_vercel_url\` / \`web_fetch_vercel_url\`.`;

  const made = [...VERCEL_CREATES].find((f) => p.flags.has(f));
  if (made) return `\`vercel ... ${made}\` creates a Vercel project: ${VERCEL_NO_PROJECT}. Deploy a preview to a project the owner already made and linked.`;

  if (sub === 'git' && second === 'connect') return production('git connect');
  // Each of these runs the "set up and link a new project" flow when the folder is not linked.
  if (['pull', 'dev', 'build', 'git', 'env'].includes(sub) && !(sub === 'dev' && p.flags.has('--local'))) {
    const cwdFlag = flag('--cwd');
    const base = typeof cwdFlag === 'string' ? (dir === null ? resolve(expandHome(cwdFlag)) : resolve(dir, expandHome(cwdFlag))) : dir;
    if (base === null || /[$`]/.test(expandHome(`${cwdFlag ?? ''}`)) || !deps.linked(base)) return `\`vercel ${sub}\` in ${base ?? 'a folder named by a variable'}, which has no .vercel/project.json, can set up and create a new Vercel project: ${VERCEL_NO_PROJECT}. Link the folder to the owner's project first: \`vercel link --yes --project <name>\`.`;
  }
  if (sub === 'deploy') {
    const path = implicit ? first : p.positionals[1];
    const cwdFlag = flag('--cwd');
    const unknown = dir === null && !(typeof cwdFlag === 'string' && cwdFlag.startsWith('/'));
    const base = typeof cwdFlag === 'string' ? (dir === null ? resolve(expandHome(cwdFlag)) : resolve(dir, expandHome(cwdFlag))) : dir;
    const target = base === null ? null : resolve(base, expandHome(path ?? '.'));
    const where = target ?? 'a folder named by a variable';
    if (unknown || /[$`]/.test(expandHome(`${cwdFlag ?? ''}`) + expandHome(`${path ?? ''}`)) || !deps.linked(target)) {
      return `\`vercel deploy\` in ${where}, which has no .vercel/project.json, would create a new Vercel project (and its first deploy goes live to everyone): ${VERCEL_NO_PROJECT}. After that, link this folder with \`vercel link --yes --project <the owner's project>\` and deploy a preview. If the folder is only named by a variable, cd to its real path first.`;
    }
    const environment = String(flag('--environment', '--target') ?? '').toLowerCase();
    // The raw words too, so a flag the parser took for a value's partner still counts.
    if (p.flags.has('--prod') || args.includes('--prod') || environment === 'production') return production(environment === 'production' ? 'deploy --environment production' : 'deploy --prod', target) ?? fresh(target);
    if (goLive) return deps.vercelProject(target)?.hasProduction ? null : readyGate(target, '`vercel deploy` (the first deploy of a project goes to production)') ?? fresh(target);
    if (vercelIdsNamed || rcNamesVercelIds() || env.VERCEL_PROJECT_ID || env.VERCEL_ORG_ID || process.env.VERCEL_PROJECT_ID || process.env.VERCEL_ORG_ID) return "`vercel deploy` with VERCEL_PROJECT_ID or VERCEL_ORG_ID set deploys to the project those name, not the one in .vercel/project.json, so the wall can't check it. This line (or a shell startup file such as ~/.zshenv) sets or may set them. Remove them and deploy from the folder linked to the owner's project.";
    const project = deps.vercelProject(target);
    if (!project) return `\`vercel deploy\` in ${target}: the wall could not read this project's settings from Vercel (\`vercel api /v9/projects/<projectId>\`), so it can't tell whether the deploy would be public. Check that you are logged in and that .vercel/project.json names the owner's project, then try again, or ask the owner.`;
    if (!project.protected) return `\`vercel deploy\` to Vercel project "${project.name}": the project has no Deployment Protection, so every deploy URL is public. Ask the owner to turn on Vercel Authentication (Settings > Deployment Protection) before you deploy.`;
    if (!project.hasProduction) return `\`vercel deploy\` to Vercel project "${project.name}": the project has never had a production deploy, and a new project's first deploy goes to production. Only the owner can approve that: ask the owner in chat. The hub runs it after their go-ahead, with HARNESS_OWNER_GO_LIVE=1 on that one command.`;
    return null;
  }
  if (sub === 'link') {
    const named = flag('--project', '-p');
    if (typeof named === 'string' && named) {
      const scope = flag('--scope', '--team', '-S');
      if (deps.projectExists(named, typeof scope === 'string' ? scope : null)) return null;
      return `\`vercel link --project ${named}\`: Vercel has no project "${named}" in this scope (or it could not be checked), and link would create it: ${VERCEL_NO_PROJECT}. Link only to a project the owner already made.`;
    }
    return `\`vercel link\` with no --project may create a new Vercel project: ${VERCEL_NO_PROJECT}. Link to the owner's existing project: \`vercel link --yes --project <name>\`.`;
  }
  if (sub === 'project') {
    if (second === 'add' || second === 'create') return `\`vercel project ${second}\` creates a Vercel project: ${VERCEL_NO_PROJECT}.`;
    if (second === 'protection' && p.positionals[2] === 'disable') return '`vercel project protection disable` turns off Deployment Protection and makes the project public: only the owner does that. To see a protected preview ask the owner to look in their own browser, or use the Vercel MCP `get_access_to_vercel_url`, and leave protection on.';
    return second === 'resume' ? production('project resume') : null;
  }
  if (sub === 'api') {
    const writes = [...p.flags.keys()].some((k) => ['-F', '-f', '--field', '--raw-field', '--input'].includes(k)) || !['GET', 'get', undefined].includes(flag('-X', '--method'));
    return writes ? '`vercel api` with a method or body can create projects or turn off protection: that is the owner\'s step. Read-only GET calls are fine.' : null;
  }
  if (sub === 'rolling-release') return ['configure', 'fetch', 'list', 'ls', undefined].includes(second) ? null : production('rolling-release');
  if (sub === 'deploy-hooks') return second === 'create' ? production('deploy-hooks create') : null;
  if (sub === 'rollback') return production('rollback');
  if (sub === 'redeploy') return p.flags.has('--prod') || args.includes('--prod') || String(flag('--environment', '--target') ?? '').toLowerCase() === 'production' ? production('redeploy --prod') : null;
  if (sub === 'templates') return p.positionals[1] === 'deploy' ? `\`vercel templates deploy\` creates a repo and a new Vercel project: ${VERCEL_NO_PROJECT}.` : null;
  if (sub === 'promote') return production('promote');
  if (sub === 'alias') {
    // `alias set <deployment> <alias>` is the default, so `alias <deployment> <alias>` sets too.
    return !p.positionals[1] || ['list', 'ls', 'remove', 'rm'].includes(p.positionals[1]) ? null : production('alias set');
  }
  if (sub === 'domains') return second === 'add' ? production('domains add') : null;
  return null;
}

// ---- spending ----

const SPEND_RULE = 'The owner wants $0 beyond their subscription and no card on file, so only the owner can approve this: ask the owner in chat. The hub runs it after their go-ahead, with HARNESS_OWNER_SPEND=1 on that one command.';

/** `vercel` subcommands (checked against `vercel <cmd> --help`, CLI 65) that buy, upgrade or create something billed. */
function vercelSpend(p, sub, second, third) {
  const spends = {
    buy: () => 'buy',
    teams: () => (second === 'create' ? 'teams create' : null),
    organizations: () => (second === 'teams' && ['create', 'add'].includes(third) ? `organizations teams ${third}` : null),
    storage: () => (second === 'create' ? 'storage create' : null),
    blob: () => (second === 'create-store' ? 'blob create-store' : null),
    integration: () => (['add', 'update', 'accept-terms'].includes(second) ? `integration ${second}` : second === 'resource' && third === 'create-threshold' ? 'integration resource create-threshold' : null),
    'integration-resource': () => (second === 'create-threshold' ? 'integration-resource create-threshold' : null),
    billing: () => (second === 'budgets' && ['set', 'remove'].includes(third) ? `billing budgets ${third}` : null),
    'ai-gateway': () => (second === 'budgets' && ['set', 'remove'].includes(third) ? `ai-gateway budgets ${third}` : null),
    install: () => 'install',
    i: () => 'install',
    domains: () => (['buy', 'transfer-in', 'renew'].includes(second) || (second === 'auto-renew' && third === 'enable') ? `domains ${second}${second === 'auto-renew' ? ' enable' : ''}` : null),
    // Upgrade only on an explicit `enable`; speed-insights upgrades by default, so only `disable` / `--disable` skips it.
    project: () => {
      if (['observability', 'priority'].includes(second)) return third === 'enable' ? `project ${second} enable` : null;
      if (second === 'speed-insights') return third === 'disable' || p.flags.has('--disable') ? null : 'project speed-insights';
      return null;
    },
  };
  if (p.help) return null;
  return spends[sub]?.() ?? null;
}

/** The endpoint, HTTP verb and arguments of a `gh api` call, or null for any other gh command. */
function parseGhApi(args) {
  if (args[0] !== 'api') return null;
  const rest = args.slice(1);
  const valued = new Set(['-X', '--method', '-H', '--header', '-f', '--raw-field', '-F', '--field', '--input', '-q', '--jq', '-t', '--template', '-p', '--preview', '--hostname', '--cache']);
  const FIELD = new Set(['-f', '--raw-field', '-F', '--field', '--input']);
  let endpoint = null;
  let method = null;
  let body = false;
  let input = null;
  const files = [];
  const fields = [];
  const field = (key, value) => {
    body = true;
    if (key === '--input') input = value;
    const from = key === '--input' ? value : ['-F', '--field'].includes(key) ? value.match(/^[^=]*=@(.*)$/)?.[1] : undefined;
    if (from !== undefined) files.push(from);
    if (key !== '--input') fields.push({ name: value.split('=')[0], value: value.slice(value.indexOf('=') + 1), file: from });
  };
  for (let j = 0; j < rest.length; j++) {
    const a = rest[j];
    const eq = a.indexOf('=');
    const long = a.startsWith('--') && eq > 0;
    const key = long ? a.slice(0, eq) : a;
    const value = () => (long ? a.slice(eq + 1) : (rest[++j] ?? ''));
    if (['-X', '--method'].includes(key)) method = value();
    else if (/^-i?X./.test(a)) method = a.slice(a.indexOf('X') + 1).replace(/^=/, '');
    else if (FIELD.has(key)) field(key, value());
    else if (/^-[fF]./.test(a)) field(a.slice(0, 2), a.slice(2));
    else if (valued.has(key)) value();
    else if (!a.startsWith('-') && endpoint === null) endpoint = a;
  }
  return { endpoint, verb: (method ?? (body ? 'POST' : 'GET')).toUpperCase(), args: rest, files, fields, input };
}

/** The text of a file gh reads (`@file`, `--input file`), or null when it is stdin or can't be read. */
const readArg = (f, cwd) => (f === '-' || (cwd === null && !/^[/~]/.test(f)) ? null : readSmall(resolve(cwd ?? '/', expandHome(f))));

/** @returns {string | null} a reason to block this `gh api` call as a billing write, or null */
function ghSpend({ endpoint, verb }, env) {
  if (env.HARNESS_OWNER_SPEND === '1') return null;
  if (!endpoint || verb === 'GET' || !/\/settings\/billing/i.test(endpoint)) return null;
  return `\`gh api ${verb} ${endpoint}\` changes GitHub billing settings (spending limits and budgets). ${SPEND_RULE}`;
}

const GRAPHQL_MERGE = /\b(mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest|mergeBranch)\b/;
const USE_PR_MERGE = 'merges without the pr-check requirement. Use `gh pr merge <number> -R <owner/repo>` instead.';
const isGraphql = (endpoint) => /(^|\/)graphql\/?$/i.test(endpoint.split(/[?#]/)[0]);

/**
 * Everything a `gh api graphql` call may send: its arguments, the whole line (the query can come from a variable or a
 * heredoc) and the files it reads. A string when part of it can't be read: stdin, a missing file, a `$(...)` query.
 */
function graphqlTexts({ args, files, fields }, cwd, command) {
  const texts = [...args, command];
  for (const f of files) {
    const text = readArg(f, cwd);
    if (text === null) return f === '-' ? 'stdin' : f;
    texts.push(text);
  }
  const sub = fields.find((f) => f.name === 'query' && f.file === undefined && /\$\(|`/.test(f.value));
  return sub ? 'a command substitution' : texts;
}

/** @returns {string | null} a reason to block this `gh api` call as a merge that skips pr-check, or null */
function ghApiMerge(api, cwd, command) {
  const { endpoint, verb } = api;
  if (!endpoint) return null;
  const path = endpoint.split(/[?#]/)[0];
  if (verb !== 'GET' && /(^|\/)pulls\/[^/]+\/merge\/?$/i.test(path)) return `\`gh api ${verb} ${endpoint}\` ${USE_PR_MERGE}`;
  if (!isGraphql(endpoint)) return null;
  const texts = graphqlTexts(api, cwd, command);
  if (typeof texts === 'string') return `\`gh api graphql\` reads its query from ${texts}, which the wall can't read, so it may be a merge or a push. Pass the query inline with -f query=..., and merge only with \`gh pr merge\`.`;
  const hit = texts.map((t) => t.match(GRAPHQL_MERGE)?.[1]).find(Boolean);
  return hit ? `\`gh api graphql\` with ${hit} ${USE_PR_MERGE}` : null;
}

// REST endpoints that write a branch: a merge into `base`, a ref create/move/delete, a file commit to `branch`.
// The owner/repo part is matched loosely, since one variable can stand for both.
const REST_BRANCH_WRITE = /^repos\/(.+?)\/(merges|git\/refs(?:\/(.+))?|contents\/.+)$/i;
const GRAPHQL_BRANCH_WRITE = /\b(updateRefs?|createCommitOnBranch)\b/g;
// A literal string value of a GraphQL argument, also inside JSON (`branchName: \"main\"`).
const graphqlStrings = (texts, key) => texts.flatMap((t) => [...t.matchAll(new RegExp(`\\b${key}\\s*:\\s*\\\\?"([^"\\\\]+)`, 'g'))].map((m) => m[1]));

/**
 * The value gh sends for a body field: from `-f/-F name=...`, `-F name=@file` or the JSON of `--input`.
 * undefined when absent, null when the wall can't read it.
 */
function bodyField({ fields, input }, name, cwd) {
  const f = fields.findLast((x) => x.name === name);
  if (f) {
    if (f.file !== undefined) return readArg(f.file, cwd)?.trim() ?? null;
    return /[$`]/.test(f.value) ? null : f.value;
  }
  if (input === null) return undefined;
  try {
    const v = JSON.parse(readArg(input, cwd))?.[name];
    return v === undefined || typeof v === 'string' ? v : null;
  } catch {
    return null;
  }
}

/** @returns {string | null} why this `gh api` call may not write a public branch without the owner's go-ahead, or null */
function ghApiBranchWrite(api, repoFlag, env, cwd, deps, command) {
  if (env.HARNESS_OWNER_PUSH === '1' || !api.endpoint) return null;
  const { endpoint, verb } = api;
  const check = (repo, written, what) => {
    const { branches, name } = publicBranchesFor(cwd, deps, repo);
    if (!branches.length) return null;
    const unread = written.length === 0 || written.some((b) => b === null || b === undefined);
    const hit = written.find((b) => typeof b === 'string' && branches.includes(b.replace(/^(refs\/)?heads\//, '')));
    if (!unread && !hit) return null;
    const why = hit ? `writes ${hit.replace(/^(refs\/)?heads\//, '')}, a public branch` : "writes a branch the wall can't read, so it may be a public one: name the branch as a literal";
    return `\`${what}\` ${why} (public in ${name}: ${branches.join(', ')}). ${PUSH_RULE}`;
  };

  if (isGraphql(endpoint)) {
    const texts = graphqlTexts(api, cwd, command);
    if (typeof texts === 'string') return null; // ghApiMerge refuses it
    const hits = new Set(texts.flatMap((t) => [...t.matchAll(GRAPHQL_BRANCH_WRITE)].map((m) => m[1])));
    // updateRef names its ref by node id and updateRefs its repo by node id, so the repo is unknown.
    if (hits.has('updateRef')) return check(null, [null], 'gh api graphql updateRef');
    // A `$variable` takes its value from elsewhere (`-f`, `--input` JSON), so no literal in the text says which branch is written.
    const variables = texts.some((t) => /\$[A-Za-z_]/.test(t));
    if (hits.has('updateRefs')) {
      const refs = variables ? [] : graphqlStrings(texts, 'name');
      const reason = check(null, refs.length ? refs.map((r) => (r.startsWith('refs/tags/') ? 'refs/tags/' : r)) : [null], 'gh api graphql updateRefs');
      if (reason) return reason;
    }
    if (hits.has('createCommitOnBranch')) {
      const repos = variables ? [] : graphqlStrings(texts, 'repositoryNameWithOwner').map((r) => repoOf(r));
      const named = variables ? [] : graphqlStrings(texts, 'branchName');
      for (const repo of repos.length ? repos : [null]) {
        const reason = check(repo, named.length ? named : [null], 'gh api graphql createCommitOnBranch');
        if (reason) return reason;
      }
    }
    return null;
  }

  if (verb === 'GET' || verb === 'HEAD') return null;
  // gh fills {owner}, {repo} and {branch} from the current folder's repo (or GH_REPO); `$` marks a part the wall can't know.
  const current = repoOf(repoFlag ?? env.GH_REPO ?? (cwd === null ? null : deps.originUrl(cwd)));
  const path = endpoint
    .replace(/^https?:\/\/[^/]+\//i, '')
    .replace(/^\//, '')
    .split(/[?#]/)[0]
    .replace(/\/$/, '')
    .replace(/\{owner\}/gi, current?.split('/')[0] ?? '$')
    .replace(/\{repo\}/gi, current?.split('/')[1] ?? '$')
    .replace(/\{branch\}/gi, () => (cwd === null ? null : deps.branch(cwd)) ?? '$');
  const m = path.match(REST_BRANCH_WRITE);
  if (!m) return null;
  const repo = /^[^/$`]+\/[^/$`]+$/.test(m[1]) ? m[1].toLowerCase() : null;
  const kind = m[2].toLowerCase();
  const field = (name) => bodyField(api, name, cwd);
  let written;
  if (kind === 'merges') written = field('base');
  else if (kind.startsWith('contents/')) written = field('branch');
  else written = m[3] ?? field('ref');
  if (typeof written === 'string' && /[$`]/.test(written)) written = null;
  if (typeof written === 'string' && /^(refs\/)?tags\//.test(written)) return null;
  return check(repo, [written], `gh api ${verb} ${endpoint}`);
}

// ---- scripts that may run vercel ----

const SCRIPT_MAX_BYTES = 200_000;

function readSmall(path) {
  try {
    return statSync(path).isFile() && statSync(path).size <= SCRIPT_MAX_BYTES ? readFileSync(path, 'utf8') : null;
  } catch {
    return null;
  }
}

const SKIP_DIRS = new Set(['node_modules', '.git', '.next', 'dist', 'build']);
let scriptBudget = 0;

function scriptsIn(d) {
  const text = readSmall(join(d, 'package.json'));
  if (!text) return null;
  try {
    return { dir: d, scripts: JSON.parse(text).scripts ?? {} };
  } catch {
    return { dir: d, scripts: {} };
  }
}

/** The nearest package.json at or above dir. */
function nearestPackage(dir) {
  for (let d = dir, i = 0; i < 8; i++) {
    const found = scriptsIn(d);
    if (found) return found;
    if (dirname(d) === d) break;
    d = dirname(d);
  }
  return null;
}

/** Every package.json under dir, three levels deep (a monorepo's apps and packages). */
function packagesBelow(dir, depth = 3, out = []) {
  if (depth < 0 || out.length > 200 || out.visited > 400) return out;
  out.visited = (out.visited ?? 0) + 1;
  let names = [];
  try {
    names = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name)).map((e) => e.name);
  } catch {}
  for (const n of names) {
    const found = scriptsIn(join(dir, n));
    if (found) out.push(found);
    packagesBelow(join(dir, n), depth - 1, out);
  }
  return out;
}

/**
 * The shell texts a command would run when it is a package script (`npm run deploy`, `yarn deploy`, `npm test`,
 * `pnpm --filter web deploy`) or a shell script file (`./deploy.sh`, `bash deploy.sh`, `source x.sh`), each with the
 * folder it runs in, so the same walls apply inside it. Empty when it is neither.
 */
function scriptRuns(word0, name, args, dir) {
  if (dir === null) return [];
  const runs = [];
  if (VERCEL_RUNNERS.has(name)) {
    if (RUNNER_NOT_RUN.has(runnerVerb(args))) return runs;
    const dd = args.indexOf('--');
    const head = dd >= 0 ? args.slice(0, dd) : args;
    const extra = dd >= 0 ? args.slice(dd + 1).join(' ') : '';
    const stop = head.findIndex((a) => !a.startsWith('-') && isVercelBin(a));
    const words = (stop >= 0 ? head.slice(0, stop) : head).filter((a) => !a.startsWith('-'));
    const moves = head.some((a) => RUNNER_CHDIR.test(a)) || words.some((w) => MONOREPO_TOOLS.has(w)) || MONOREPO_TOOLS.has(name);
    const pkgs = new Map();
    const near = nearestPackage(dir);
    if (near) pkgs.set(near.dir, near);
    if (moves) {
      for (const w of head) {
        const m = w.match(/^(?:-C|--dir|--prefix|--cwd|-w|--workspace)=(.+)$/);
        const at = m ? m[1] : RUNNER_CHDIR.test(w) ? head[head.indexOf(w) + 1] : null;
        const found = at && !at.startsWith('-') ? scriptsIn(resolve(dir, expandHome(at))) : null;
        if (found) pkgs.set(found.dir, found);
      }
      if (near) for (const found of packagesBelow(near.dir)) pkgs.set(found.dir, found);
    }
    for (const pkg of pkgs.values()) {
      const alias = { t: 'test', tst: 'test', it: 'install' };
      for (const word of new Set(words.flatMap((w) => (w === 'restart' ? ['restart', 'stop', 'start'] : [w, alias[w] ?? w])))) {
        if (typeof pkg.scripts[word] !== 'string') continue;
        for (const text of [pkg.scripts[`pre${word}`], `${pkg.scripts[word]} ${extra}`, pkg.scripts[`post${word}`]]) if (typeof text === 'string') runs.push({ text, dir: pkg.dir });
      }
    }
    return runs;
  }
  const files = SHELLS.has(name) ? args.filter((a) => !a.startsWith('-')) : name === 'source' || name === '.' ? args.slice(0, 1) : /\.(sh|bash|zsh)$/.test(word0) || word0.startsWith('./') ? [word0] : [];
  for (const f of files) {
    const text = readSmall(resolve(dir, expandHome(f)));
    if (text) {
      runs.push({ text, dir });
      break;
    }
  }
  return runs;
}

// ---- the whole command ----

const SHELL_NAME = /^(sh|bash|zsh|dash|ksh|csh|tcsh|fish|source|\.|eval)$/;
const STDIN_WRAPPERS = /^(env|command|builtin|exec|nice|nohup|time|timeout|sudo|doas|busybox|stdbuf|arch|noglob|caffeinate|setsid|ionice|gtimeout|su|pkexec|xargs|parallel|\w+=\S*)$/;
// Fail closed: with quotes, backslashes and `${}` removed, a command that names vercel and feeds a
// shell through a pipe, process substitution or heredoc is refused, wherever that vercel text sits.
function stdinShell(command) {
  const flat = command.replace(/\$\{[^}]*\}|['"\\]/g, '');
  if (!/(^|[^\w-])(vercel|vc)(?![\w-])/i.test(flat)) return false;
  if (/(^|[\s;&|])(eval|source)\s+["']?(\$\(|`)[^)`]*(^|[^\w-])(vercel|vc)(?![\w-])/i.test(command) || /(^|[\s;&|])(source|\.)\s+<\(/.test(flat) || />(?=\()[^)]*(^|[\s;&|/(])(sh|bash|zsh|dash|ksh|csh|tcsh|fish)(?![\w-])/.test(flat)) return true;
  const shell = (stage) => {
    const words = stage.split(/[;&\n]/)[0].replace(/[(){}]/g, ' ').replace(/[<>]\S*/g, ' ').trim().split(/\s+/).map((w) => w.replace(/^.*\//, ''));
    if (SHELL_NAME.test(words[0])) return true;
    if (/^(xargs|parallel)$/.test(words[0]) && words.some((w) => /^(vercel|vc)$/i.test(w))) return true;
    return STDIN_WRAPPERS.test(words[0]) && words.some((w) => SHELL_NAME.test(w));
  };
  if (flat.split(/\|&?/).slice(1).some(shell)) return true;
  if (/(^|[\s;&|(])parallel(?![\w-])[^;&|]*\s(vercel|vc)(\s|$)/.test(flat)) return true;
  return /(^|[\s;&|(])(sh|bash|zsh|dash|ksh|csh|tcsh|fish)(\s+[^\s;&|<>]+)*?\s*\d*(<<|<\s*<?\()/.test(flat);
}

const isGitBin = (w) => /^(gh|git)$/i.test(basename(w));
// A command word that is wholly a substitution or default naming gh or git: `$(which gh)`, `${G:-git}`.
const substitutesGit = (word) => /^(\$\(|\$\{|`)[\s\S]*[)}`]$/.test(word) && /(^|[^\w.])(gh|git)(?![\w.-])/i.test(word);

/**
 * True when the program name `word` runs is built from a variable this line sets and may be vercel, gh or git
 * (`x=ver; ${x}cel`, `G=gh; $G`, `a=$(printf ...); $a`). A literal last path part (`$BIN/eslint`) is not, a plain `$NAME` the line
 * never sets counts as empty, and a variable set to a plain value is filled in and checked
 * (`PY=python3; $PY`).
 */
function assignsNameOf(word, command) {
  let cut = 0;
  let depth = 0;
  for (let i = 0; i < word.length; i++) {
    if (word[i] === '$' && word[i + 1] === '{') {
      depth++;
      i++;
    } else if (word[i] === '}' && depth) depth--;
    else if (word[i] === '/' && !depth) cut = i + 1;
  }
  const tail = word.slice(cut);
  if (!/[$`]/.test(tail)) return false;
  const plain = /\$([A-Za-z_]\w*)|\$\{([A-Za-z_]\w*)\}/g;
  // Other expansions (`${!x}`, `${x,,}`, `${x/a/b}`, `${1}`, `$(...)`) can't be filled in: refuse them when the line sets or reads variables.
  if (/[$`]/.test(tail.replace(plain, ''))) return /=|\b(read|set|for|mapfile|readarray|getopts)\b/.test(command);
  let options = [tail];
  for (const [ref, a, b] of tail.matchAll(plain)) {
    const name = a ?? b;
    if (new RegExp(`\\b(read|for|mapfile|readarray|getopts|printf\\s+-v)\\b[^;&|]*\\b${name}\\b|(^|[^\\w])${name}(\\[[^\\]]*\\]|\\+)=`).test(command)) return true;
    const values = [...command.matchAll(new RegExp(`(^|[^\\w-])${name}=([^\\s;&|]*)`, 'g'))].map((m) => m[2].replace(/['"]/g, ''));
    if (!values.length) values.push('');
    if (values.some((v) => /[$`\\(]/.test(v))) return true;
    options = options.flatMap((o) => values.map((v) => o.replace(ref, v))).slice(0, 64);
  }
  return options.some((o) => isVercelBin(o) || isGitBin(o));
}

/**
 * @param {string} command the Bash command
 * @param {string} cwd the folder it runs in
 * @returns {string | null} why it is blocked, or null to let it run
 */
export function decide(command, cwd, deps = realDeps, depth = 0, inherited = {}) {
  // The owner's review call is for the one merge command it is typed on. It does not pass into a nested command line
  // (`HARNESS_OWNER_REVIEW=1 bash -c 'gh pr merge 5; gh pr merge 6'`), where one flag would cover several merges.
  if (depth > 0 && inherited.HARNESS_OWNER_REVIEW) inherited = { ...inherited, HARNESS_OWNER_REVIEW: '' };
  if (depth === 0) {
    scriptBudget = 60;
    vercelDeadline = Date.now() + 30_000;
    vercelLookups.clear();
    freshnessCache.clear();
    vercelIdsNamed = false;
    lineSawOther = false;
    lineText = command;
    lineAliases = new Map();
  }
  // `export VERCEL_PROJECT_ID=...` earlier in the line (or in a script) points the CLI at another project. Quotes and
  // backslashes are dropped first (`VERCEL_PROJ''ECT_ID`); `export $(...)` and `set -a` can set it without naming it.
  const bare = command.replace(/['"\\]/g, '');
  if (/VERCEL_(PROJECT|ORG)_ID|\b(export|declare|typeset)\s+(-\S+\s+)*[$`]|\beval\s+(\$\(|`)\s*(cat|<|head|tail|grep|sed|awk|cut)\b|\bset\s+-[a-z]*a/.test(bare)) vercelIdsNamed = true;
  if (/harness-steward\.key/.test(command) && !/\bcos\.mjs['"]?\s+pr-marker\b/.test(command)) return "the PR steward's signing key (harness-steward.key) is read only by `cos.mjs pr-marker`; a review can't be signed by hand.";
  // Commands fed to a shell on stdin (`... | sh`, `bash <<EOF`) are not parsed, so a vercel command in one can't be checked.
  if (stdinShell(command)) return 'a shell that reads its commands from stdin or a heredoc and mentions vercel can\'t be checked. Run the vercel command directly, not through a pipe or heredoc into a shell.';
  let dir = cwd;
  let unlinked = false;
  const saved = [];
  const heads = new Map();
  for (const raw of splitCommands(command)) {
    if (raw.length === 1 && raw[0] === OPEN) {
      saved.push(dir);
      continue;
    }
    if (raw.length === 1 && raw[0] === CLOSE) {
      if (saved.length) dir = saved.pop();
      continue;
    }
    if (raw[0] === 'command' && /^-[vV]$/.test(raw[1] ?? '')) continue;
    const unwrapped = unwrap(raw);
    const env = { ...inherited, ...unwrapped.env };
    const words = unwrapped.words;
    // `env -C dir cmd` runs cmd in dir; a folder named by a variable is unknown.
    const here = unwrapped.chdir === null || dir === null ? dir : /[$`]/.test(unwrapped.chdir) ? null : resolve(dir, expandHome(unwrapped.chdir));
    if (unwrapped.inner && depth < 3) {
      const nested = decide(unwrapped.inner, here, deps, depth + 1, env);
      if (nested) return nested;
    }
    if (!words.length) continue;
    words[0] = words[0].replace(/^=/, '');
    // A command "name" with a space in it is a command line passed whole (`watch 'vercel --prod'`).
    if (/\s/.test(words[0]) && depth < 3) {
      const nested = decide(words.join(' '), here, deps, depth + 1, env);
      if (nested) return nested;
      continue;
    }
    const name = basename(words[0]);
    const args = words.slice(1);
    deployPrior = lineSawOther;
    if (!HARMLESS_BEFORE.has(name)) lineSawOther = true;
    if (name === 'popd') {
      dir = null;
      continue;
    }
    if (name === 'cd' || name === 'pushd') {
      const target = args.find((a) => !a.startsWith('-') || a === '-');
      if (target === '-') {
        dir = null;
        continue;
      }
      const t = expandHome(target ?? '~');
      // A folder named by a variable or command can't be known here; checks that need it are skipped.
      dir = dir === null || /[$`]/.test(t) ? null : resolve(dir, t);
      continue;
    }
    if (depth < 3) {
      for (const run of scriptRuns(words[0], name, args, here)) {
        if (--scriptBudget < 0) {
          // Out of budget: only a script that mentions vercel is worth refusing.
          if (/\b(vercel|vc)\b/i.test(run.text)) return 'this command runs too many nested scripts to check; run the vercel command directly so it can be read.';
          continue;
        }
        const inner = decide(run.text, run.dir, deps, depth + 1, env);
        if (inner) return inner;
      }
    }
    if (name === 'eval' && depth < 3) {
      const inner = decide(args.join(' '), dir, deps, depth + 1, env);
      if (inner) return inner;
      continue;
    }
    if (SHELLS.has(name) && depth < 3) {
      const c = args.indexOf('-c');
      const flagC = c >= 0 ? c : args.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a));
      const at = args[flagC + 1] === '--' ? flagC + 2 : flagC + 1;
      if (flagC >= 0 && args[at] != null) {
        const inner = decide(args[at], here, deps, depth + 1, env);
        if (inner) return inner;
      }
      continue;
    }
    if ((['rm', 'mv', 'unlink', 'rmdir', 'find', 'trash', 'shred'].includes(name) && args.some((a) => /\.vercel\b/.test(a))) || (name === 'git' && args.includes('clean'))) unlinked = true;
    if ((/[$`]/.test(words[0]) && (/(^|[^\w-])(vercel|vc)(?![\w-])/i.test(command.replace(/['"\\]/g, '')) || assignsNameOf(words[0], command))) || substitutesGit(words[0]) || /\\(x[0-9a-f]|u[0-9a-f]|[0-7])/i.test(words[0])) return 'a command name built from a variable, a substitution or an escape code can\'t be checked when the line mentions vercel, or when it may be vercel, gh or git. Run the command by its plain name.';
    if (/^(.*\/)?[^/]*(vercel|vc)[^/]*$/i.test(words[0]) && /[{*?[]/.test(words[0]) && !isVercelBin(words[0])) return 'a command name built from a glob or brace expansion that includes vercel can\'t be checked. Run `vercel` by its plain name.';
    if (depth < 3 && (STRING_RUNNERS.has(name) || name === 'git')) {
      // Programs that run a string they are given as a command line: `watch 'vercel --prod'`, `git rebase -x '...'`, `git -c alias.d='!...' d`.
      const lines = args.flatMap((a, j) => {
        const alias = a.match(/^(?:alias\.[^=]+=)?!([\s\S]*)$/);
        if (name === 'git') return alias ? [alias[1]] : ['foreach', '-x', '--exec', 'run'].includes(args[j - 1]) ? [a] : [];
        return /\s/.test(a) ? [a] : [];
      });
      for (const line of lines) {
        const nested = decide(line, here, deps, depth + 1, env);
        if (nested) return nested;
      }
    }
    if (name === 'find' && depth < 3) {
      const e = args.findIndex((a) => a === '-exec' || a === '-execdir' || a === '-ok');
      if (e >= 0) {
        const end = args.findIndex((a, j) => j > e && (a === ';' || a === '+'));
        const inner = decide(args.slice(e + 1, end < 0 ? undefined : end).map((w) => `'${w.replace(/'/g, `'\\''`)}'`).join(' '), here, deps, depth + 1, env);
        if (inner) return inner;
      }
    }
    let vercelArgs = null;
    if (isVercelBin(name)) vercelArgs = args;
    let vdir = here;
    if (!vercelArgs && VERCEL_RUNNERS.has(name)) {
      const call = args.findIndex((a) => a === '-c' || a === '--call');
      if (call >= 0 && args[call + 1] != null) {
        const inner = decide(args[call + 1], here, deps, depth + 1, env);
        if (inner) return inner;
      }
      const at = args.findIndex((a) => !a.startsWith('-') && isVercelBin(a));
      if (at >= 0 && !RUNNER_NOT_RUN.has(runnerVerb(args))) {
        vercelArgs = args.slice(at + 1);
        // A runner option such as `pnpm -C app` or `--filter web` changes the folder.
        if (args.slice(0, at).some((a) => RUNNER_CHDIR.test(a) || a === 'workspace')) vdir = null;
      }
    }
    if (vercelArgs) {
      // A `.vercel` removed earlier on the same line is gone by the time vercel runs.
      if (['-r', '--recursive'].some((f) => args.includes(f)) && VERCEL_RUNNERS.has(name) && depth < 3) vdir = null;
      const sp = parseVercel(vercelArgs);
      const spFirst = sp.positionals[0];
      const spSub = VERCEL_ALIAS[spFirst] ?? spFirst;
      const spend = env.HARNESS_OWNER_SPEND === '1' ? null : vercelSpend(sp, spSub, sp.positionals[1], sp.positionals[2]);
      if (spend && /budgets/.test(spend)) return `\`vercel ${spend}\` changes a budget, which is the owner's Spend Management cap. Removing or raising it is not a worker's step: the owner or the hub does it. ${SPEND_RULE}`;
      if (spend) return `\`vercel ${spend}\` upgrades a plan, adds billing or creates a paid resource. ${SPEND_RULE}`;
      const reason = checkVercel(vercelArgs, env, vdir, unlinked ? { ...deps, linked: () => false } : deps);
      if (reason) return reason;
      // `vercel env run -- <command>` runs the command: check it too.
      const parsed = parseVercel(vercelArgs);
      const dashes = vercelArgs.indexOf('--');
      if (dashes >= 0 && parsed.positionals[0] === 'env' && parsed.positionals[1] === 'run' && depth < 3) {
        const inner = decide(vercelArgs.slice(dashes + 1).map((w) => `'${w.replace(/'/g, `'\\''`)}'`).join(' '), vdir, deps, depth + 1, env);
        if (inner) return inner;
      }
      continue;
    }
    if (name === 'gh') {
      if (unwrapped.xargs && takeRepoFlag(args).rest[0] === 'api') return '`xargs gh api` adds arguments the wall can\'t see, so it may merge or write a public branch. Run `gh api` with its arguments written out.';
      const reason = checkGh(args, env, dir, deps, command);
      if (reason) return reason;
    }
    if (name !== 'git') continue;
    const alias = expandAlias(args, here ?? cwd, deps);
    if (alias.refuse) return alias.refuse;
    if (alias.shell !== undefined) {
      const nested = depth < 3 ? decide(alias.shell, here, deps, depth + 1, env) : 'these git aliases nest too deep for the wall to read. Run the git command they stand for.';
      if (nested) return nested;
      continue;
    }
    const gitArgs = alias.args;
    const { sub, rest } = parseGit(gitArgs, here);
    if (sub === 'send-pack') return '`git send-pack` pushes without the checks `git push` gets. Use `git push origin <your-branch>`.';
    if (unwrapped.xargs && sub === 'push') return '`xargs git push` adds arguments the wall can\'t see, so it may push to another remote or a public branch. Write the push out: `git push origin <your-branch>`.';
    const reason = checkGit(gitArgs, dir ?? cwd, deps) ?? checkPublicPush(gitArgs, env, here, deps, heads) ?? (sub === 'config' ? noteAliasConfig(rest) : null);
    if (reason) return reason;
    trackSwitch(gitArgs, here, deps, heads);
  }
  return null;
}

/** Reads the hook input, prints a deny decision when a wall applies. Never throws. */
export function main(stdin, deps = realDeps, write = (s) => process.stdout.write(s)) {
  try {
    const input = JSON.parse(stdin);
    if (input?.tool_name !== 'Bash') return;
    const command = input?.tool_input?.command;
    if (typeof command !== 'string') return;
    const reason = decide(command, input.cwd || process.cwd(), deps);
    if (!reason) return;
    write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `Harness wall (walls.mjs): ${reason}` } }));
  } catch {
    // fail open: a bug in this hook must never block Bash
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let stdin = '';
  try {
    stdin = readFileSync(0, 'utf8');
  } catch {}
  main(stdin);
  process.exitCode = 0;
}
