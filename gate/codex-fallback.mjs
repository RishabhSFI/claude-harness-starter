import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { builtBy, familiesIn, reviewOfHead } from '../pr-policy.mjs';
import { checkState, evaluatePr, ghFetchPr, policyFor } from '../cos-tools.mjs';
import { fallbackReservation, legacyConflict, liveClaims, repoAliases, sharedQueue } from '../coord.mjs';

const sha = /^[0-9a-f]{40}$/;
const home = resolve(import.meta.dirname, '..');

export function target(ref, projects) {
  const m = /^([\w.-]+\/[\w.-]+)#([1-9]\d*)$/.exec(ref);
  const repo = m && projects.flatMap(p => p.repos ?? []).find(r => r.toLowerCase() === m[1].toLowerCase());
  if (!repo || !Number.isSafeInteger(Number(m[2]))) throw Error('Expected a registered owner/repo#number');
  return { repo, number: Number(m[2]), aliases: repoAliases(projects) };
}

function hasTrustedReportForDiff(pr, trusted, kind) {
  const suffix = ' (commit ' + pr.headRefOid + ', base ' + pr.baseRefOid + ')';
  let passed = false;
  for (const c of pr.comments ?? []) {
    if (!trusted.includes(c.author?.login?.toLowerCase())) continue;
    const [line, report] = (c.body ?? '').trim().split(/\r?\n/);
    if (!line.startsWith(kind + ': ') || !line.endsWith(suffix)) continue;
    const link = report?.match(/^Report: (\S+)$/)?.[1];
    const record = pr.comments.find(r => r.url === link && trusted.includes(r.author?.login?.toLowerCase()));
    if (line !== kind + ': pass' + suffix || !link?.startsWith(pr.url + '#issuecomment-') ||
        !record || record === c) return false;
    const [title, summary] = (record.body ?? '').trim().split(/\r?\n/);
    if (title !== kind + ' report: pass' + suffix || !/^Summary: \S/.test(summary)) return false;
    passed = true;
  }
  return passed;
}

export function inspect(ref, pr, text, policy, now = new Date()) {
  const { repo, number, aliases } = ref;
  const lease = fallbackReservation(text, repo, number, aliases, now);
  const blocked = [];
  const head = pr.headRefOid;
  const base = pr.baseRefOid;
  const source = pr.headRefName?.toLowerCase();
  const other = liveClaims(text, now, aliases).some(c =>
    (c.item === lease.item && (c.owner !== 'codex' || c.branch.toLowerCase() !== lease.branch)) ||
    (c.item.split(':')[0] === lease.item.split(':')[0] && c.branch.toLowerCase() === source && c.item !== lease.item));
  if (!lease.active || other || legacyConflict(text, lease.item, source ?? '', now, aliases, 'codex')) blocked.push('claim');
  if (pr.number !== number || pr.url !== 'https://github.com/' + repo + '/pull/' + number ||
      pr.isCrossRepository !== false || pr.state !== 'OPEN' || pr.isDraft !== false || pr.autoMergeRequest !== null ||
      !source || !/^[\w./-]+$/.test(pr.baseRefName ?? '') || !sha.test(head) || !sha.test(base)) blocked.push('target');
  if (!Number.isInteger(pr.changedFiles) || pr.changedFiles < 1 || pr.files?.length < pr.changedFiles || !pr.files?.length)
    blocked.push('file list');
  if (![null, '', 'APPROVED'].includes(pr.reviewDecision)) blocked.push('GitHub review');
  const result = evaluatePr(pr, { ...policy, publicBase: true, ownerReview: false });
  const pending = pr.statusCheckRollup?.some(c => checkState(c) === 'pending');
  const failed = pr.statusCheckRollup?.some(c => checkState(c) === 'fail');
  for (const line of result.lines) {
    if (line.name === 'red-team' && line.status === 'FLAG' && hasTrustedReportForDiff(pr, policy.trusted, 'Red team')) continue;
    if (line.name === 'checks' && pending && !failed) continue;
    if (['FAIL', 'FLAG'].includes(line.status)) blocked.push(line.name);
  }
  const unfinished = /^security audit:\s*(?:pending|fail(?:ed)?|skipped|not run)\b/im.test(pr.body);
  if (unfinished || !hasTrustedReportForDiff(pr, policy.trusted, 'Security audit')) blocked.push('audit evidence');
  const builder = builtBy(pr.body);
  const builders = builder?.families ?? [];
  const marker = reviewOfHead(pr.comments, head, policy.trusted, pr.baseRefName);
  const reviewers = familiesIn(marker?.reviewer);
  if (!builders.length || reviewers.length !== 1 || builders.includes(reviewers[0])) blocked.push('independent family');
  const computing = pr.mergeable === 'UNKNOWN' || pr.mergeStateStatus === 'UNKNOWN';
  const waitingForCi = pending && pr.mergeStateStatus === 'BLOCKED';
  const clean = pr.mergeStateStatus === 'CLEAN' && pr.mergeable === 'MERGEABLE';
  if (pr.mergeable === 'CONFLICTING' || !(clean || computing || waitingForCi)) blocked.push('merge state');
  const state = blocked.length ? 'blocked' : pending || computing ? 'waiting' : 'ready';
  return { state, blocked, head, base, branch: pr.baseRefName, reservation: lease.branch };
}

export async function run(mode, { read, confirm, merge, sleep = delay }) {
  if (!['check', 'watch', 'merge'].includes(mode)) throw Error('Expected check, watch or merge');
  let snapshot = read();
  while (mode === 'watch' && snapshot.state === 'waiting') {
    await sleep(30000);
    snapshot = read();
  }
  if (mode !== 'merge' || snapshot.state !== 'ready') return snapshot;
  if (confirm(snapshot) !== true) return { state: 'declined' };
  const fresh = read();
  if (fresh.state !== 'ready' || fresh.head !== snapshot.head || fresh.base !== snapshot.base ||
      fresh.branch !== snapshot.branch || fresh.body !== snapshot.body || fresh.source !== snapshot.source)
    return { state: 'changed', blocked: fresh.blocked };
  merge(fresh.head);
  return { state: 'submitted', head: fresh.head };
}

export function approve(label, snapshot, dialog = spawnSync) {
  const message = ['Squash merge ' + label + '?', 'Into ' + snapshot.branch, 'Head ' + snapshot.head, 'Base ' + snapshot.base].join('\n');
  const script = [
    'on run argv',
    'set choice to display dialog (item 1 of argv) with title "Codex merge approval" buttons {"Cancel", "Merge"} default button "Cancel" cancel button "Cancel" giving up after 120',
    'if gave up of choice then return "Cancel"',
    'return button returned of choice',
    'end run',
  ].join('\n');
  const r = dialog('/usr/bin/osascript', ['-e', script, message], { encoding: 'utf8', timeout: 125000 });
  return r.status === 0 && r.stdout.trim() === 'Merge';
}

export function mergeArgs({ repo, number }, head) {
  return ['pr', 'merge', String(number), '-R', repo, '--squash', '--match-head-commit', head];
}

async function main([mode, label, ...extra]) {
  if (extra.length) throw Error('Unexpected option');
  const queue = sharedQueue(home);
  const root = resolve(queue, '../../..');
  if (mode === 'merge' && root !== home) throw Error('Merge only from the shared harness checkout');
  const registry = join(root, 'projects.json');
  const ref = target(label, JSON.parse(readFileSync(registry, 'utf8')).projects);
  const { repo, number } = ref;
  const result = await run(mode, {
    read() {
      const pr = ghFetchPr({ repo, number, fallback: true }, 'gh');
      const decision = inspect(ref, pr, readFileSync(queue, 'utf8'), policyFor(repo, registry));
      return { ...decision, body: pr.body, source: pr.headRefName };
    },
    confirm: snapshot => approve(repo + '#' + number, snapshot),
    merge(head) {
      const r = spawnSync('gh', mergeArgs(ref, head),
        { encoding: 'utf8', timeout: 60000 });
      if (r.status !== 0) throw Error('Merge unconfirmed. Check GitHub before retrying.');
    },
  });
  const { state, head, base, branch, blocked, reservation } = result;
  console.log(JSON.stringify({ state, head, base, branch, blocked, reservation }));
  if (!['ready', 'submitted'].includes(state)) process.exitCode = 1;
}

if (import.meta.main) main(process.argv.slice(2)).catch(e => {
  console.error('codex-fallback:', e.message);
  process.exitCode = 2;
});
