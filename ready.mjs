// The go-live readiness check: four lines for one project, each PASS or FAIL with its evidence.
// The fields are recorded by hand in the project's `ops` block (ops.mjs). This file only reads them, so a
// PASS means "recorded", not "proven". Pure logic here; cos.mjs prints it and walls.mjs asks it before a first go-live.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';

export const RUNBOOK_HEADINGS = [
  { name: 'who to tell', words: 'who to tell' },
  { name: 'take the site down safely', words: 'take the site down' },
  { name: 'restore', words: 'restore' },
  { name: 'roll back', words: 'roll back' },
  { name: 'rotate a key', words: 'rotate a key' },
];

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
/** A real calendar date written YYYY-MM-DD that reads back the same, and is not after today. */
const isDate = (v) => {
  const m = typeof v === 'string' ? DATE.exec(v) : null;
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  const iso = Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
  return iso === v && v <= new Date().toISOString().slice(0, 10);
};

/** realpath, or the resolved path when it does not exist; lower-cased on macOS, whose disks ignore case. */
export const canon = (p) => {
  let r;
  try {
    r = realpathSync(p);
  } catch {
    r = resolve(p);
  }
  return process.platform === 'darwin' ? r.toLowerCase() : r;
};
const insideDir = (dir, root) => dir === root || dir.startsWith(root.endsWith(sep) ? root : root + sep);
const expand = (p) => (p === '~' ? homedir() : p.startsWith('~/') ? join(homedir(), p.slice(2)) : p);

export const realFs = {
  exists: (p) => existsSync(p),
  read: (p) => readFileSync(p, 'utf8'),
  real: (p) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  },
};

const pass = (name, note) => ({ name, status: 'PASS', note });
const fail = (name, note) => ({ name, status: 'FAIL', note });

/** Headings from the runbook template that the text lacks. Only markdown heading lines count. */
export function missingHeadings(text) {
  const headings = String(text).split('\n').filter((l) => /^#{1,6}\s+\S/.test(l)).map((l) => l.replace(/^#+\s*/, '').toLowerCase());
  return RUNBOOK_HEADINGS.filter((h) => !headings.some((l) => l.includes(h.words))).map((h) => h.name);
}

function backupLine(ops) {
  const name = '1 backup';
  const { where, lastRestoreTest } = ops.backup;
  if (!where) return fail(name, 'no backup recorded (ops.backup.where is empty)');
  if (!lastRestoreTest) return fail(name, `backup recorded (${where}) but no restore test: a backup never restored in a drill does not pass`);
  if (!isDate(lastRestoreTest)) return fail(name, `ops.backup.lastRestoreTest is "${lastRestoreTest}", not a date (YYYY-MM-DD)`);
  return pass(name, `${where}; last restore test ${lastRestoreTest}`);
}

function errorsLine(ops) {
  const name = '2 error alerts';
  const { errors, testAlertReceivedOn } = ops.alerts;
  if (!errors) return fail(name, 'no place for errors recorded (ops.alerts.errors is empty)');
  if (!testAlertReceivedOn) return fail(name, `errors go to ${errors} but no test alert is recorded as received on the owner's phone (ops.alerts.testAlertReceivedOn)`);
  if (!isDate(testAlertReceivedOn)) return fail(name, `ops.alerts.testAlertReceivedOn is "${testAlertReceivedOn}", not a date (YYYY-MM-DD)`);
  return pass(name, `${errors}; test alert received ${testAlertReceivedOn}`);
}

function uptimeLine(ops) {
  const name = '3 uptime';
  return ops.alerts.uptime ? pass(name, ops.alerts.uptime) : fail(name, 'no uptime check recorded (ops.alerts.uptime is empty)');
}

function runbookLine(project, fs) {
  const name = '4 runbook';
  const path = project.ops.runbook;
  if (!path) return fail(name, 'no runbook recorded (ops.runbook is empty). Start from templates/runbook.md');
  const candidates = isAbsolute(expand(path)) ? [expand(path)] : project.checkouts.map((c) => resolve(c, path));
  const existing = candidates.filter((c) => fs.exists(c));
  if (!existing.length) return fail(name, `${path} not found in ${candidates.length > 1 ? 'any checkout' : 'the checkout'}`);
  const real = fs.real ?? canon;
  const roots = project.checkouts.map((c) => real(c));
  const found = existing.find((c) => roots.some((r) => insideDir(real(c), r)));
  if (!found) return fail(name, `${path} resolves outside this project's checkouts (${project.checkouts.join(', ')}). Keep the runbook inside the project's folder`);
  let text;
  try {
    text = fs.read(found);
  } catch (e) {
    return fail(name, `${found} could not be read (${e.code ?? 'error'})`);
  }
  const missing = missingHeadings(text);
  return missing.length ? fail(name, `${found} lacks the headings: ${missing.join(', ')}`) : pass(name, found);
}

/**
 * @param {{ops: object | null, checkouts: string[]}} project a registry project
 * @returns {{name: string, status: 'PASS' | 'FAIL', note: string}[]}
 */
export function readyLines(project, fs = realFs) {
  if (!project?.ops) return [fail('ops', 'no ops block in projects.json for this project')];
  return [backupLine(project.ops), errorsLine(project.ops), uptimeLine(project.ops), runbookLine(project, fs)];
}

export const readyOk = (lines) => lines.every((l) => l.status === 'PASS');

/** Everything is "report only" unless the project is not live and holds real data: those are the only ones the wall blocks. */
export const blocksGoLive = (project) => project?.ops?.realData === 'yes' && project.ops.live === 'no';

export function renderReady(project, lines) {
  const ok = readyOk(lines);
  const mode = blocksGoLive(project) ? 'the go-live wall blocks until this passes' : 'report only: the wall blocks nothing for this project';
  const head = `ready ${project.id}: ${ok ? 'PASS' : 'FAIL'} (${mode}; fields are recorded by hand, nothing here proves them true)`;
  return [head, ...lines.map((l) => `${l.name}: ${l.status} - ${l.note}`)].join('\n');
}

const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** @returns {{project: object | null, error?: string}} by id first, then by alias. */
export function findProject(projects, key) {
  const k = norm(key ?? '');
  if (!k) return { project: null, error: 'usage: cos.mjs ready <project id or alias>' };
  const byId = projects.filter((p) => norm(p.id) === k);
  const found = byId.length ? byId : projects.filter((p) => (p.aliases ?? []).some((a) => norm(a) === k));
  if (found.length > 1) return { project: null, error: `"${key}" matches more than one project (${found.map((p) => p.id).join(', ')}). Use the id.` };
  return found.length ? { project: found[0] } : { project: null, error: `no project "${key}" in the registry` };
}

/** The project whose checkout holds this folder, or null. */
export function projectForFolder(projects, folder) {
  if (!folder) return null;
  const dir = canon(folder);
  return projects.find((p) => p.checkouts.some((c) => insideDir(dir, canon(c)))) ?? null;
}

/** A not-live real-data project whose id or checkout folder name appears in any argument (a deployment URL names its project). */
export function projectNamedIn(projects, args) {
  const text = (args ?? []).map((a) => String(a).toLowerCase());
  return projects.filter(blocksGoLive).find((p) => [p.id, ...p.checkouts.map((c) => basename(c))].some((n) => n && text.some((a) => a.includes(String(n).toLowerCase())))) ?? null;
}

/**
 * The wall's question for one first go-live.
 * @returns {null | {project: object, ok: boolean, lines: object[]}} null when no rule applies (no project, live, or unknown)
 */
export function goLiveVerdict(projects, folder, fs = realFs, args = null) {
  const candidates = [projectForFolder(projects, folder), args ? projectNamedIn(projects, args) : null].filter(blocksGoLive);
  const verdicts = candidates.map((project) => {
    const lines = readyLines(project, fs);
    return { project, ok: readyOk(lines), lines };
  });
  return verdicts.find((v) => !v.ok) ?? verdicts[0] ?? null;
}

/** What the owner and the hub do, for the message the wall prints. */
export function goLiveBlockMessage({ project, lines }, how) {
  const failing = lines.filter((l) => l.status === 'FAIL').map((l) => `${l.name}: ${l.note}`).join('; ');
  return `${how} would put ${project.name} (${project.id}) live with real data, and it is not ready: ${failing}. The owner does the steps in the README ("Telegram alerts: owner steps") and on each provider page; the hub then records each one in ops in projects.json (backup.where, backup.lastRestoreTest, alerts.errors, alerts.testAlertReceivedOn, alerts.uptime, runbook). Run \`node cos.mjs ready ${project.id}\` until every line shows PASS, then run the go-live again with HARNESS_OWNER_GO_LIVE=1.`;
}
