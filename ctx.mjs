// `cos.mjs ctx`: where this chat stands against the size thresholds. Reads only the transcript head and tail.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { BACKSTOP, GROWTH_WARN, HUB_GROWTH_WARN, defaultStateDir, firstHistory, latestHistory } from './size-guard.mjs';
import { notePath } from './state-note.mjs';

export const projectsDir = () => process.env.COS_PROJECTS_DIR || join(homedir(), '.claude', 'projects');
const slug = (cwd) => cwd.replace(/[^A-Za-z0-9-]/g, '-');

/** Newest transcript for the session id, else for the cwd's project folder. */
export function findTranscript({ session, cwd = process.cwd(), dir = projectsDir() } = {}) {
  const id = session || process.env.CLAUDE_CODE_SESSION_ID;
  const ls = (p) => { try { return readdirSync(p); } catch { return []; } };
  if (id && /^[\w.-]+$/.test(id)) {
    for (const f of ls(dir)) { const p = join(dir, f, `${id}.jsonl`); if (existsSync(p)) return p; }
  }
  const folder = join(dir, slug(cwd));
  const files = ls(folder).filter((n) => n.endsWith('.jsonl')).map((n) => join(folder, n));
  return files.map((p) => ({ p, m: statSync(p).mtimeMs })).sort((a, b) => b.m - a.m)[0]?.p ?? null;
}

export function ctxStatus(transcriptPath, { stateDir = defaultStateDir(), hub = false } = {}) {
  const id = basename(transcriptPath, '.jsonl');
  const tokens = latestHistory(transcriptPath);
  const baseline = firstHistory(transcriptPath);
  let saved = null;
  try { saved = Number(readFileSync(join(stateDir, 'base', id), 'utf8')) || null; } catch {}
  const base = saved ?? baseline;
  const warnAt = hub ? HUB_GROWTH_WARN : GROWTH_WARN;
  let lastWarned = null;
  try { lastWarned = Number(readFileSync(join(stateDir, id), 'utf8')) || null; } catch {}
  const np = notePath(id);
  return {
    session: id, tokens, baseline: base, growth: tokens !== null && base !== null ? tokens - base : null,
    thresholds: { growth: warnAt, backstop: BACKSTOP }, warned: lastWarned !== null, lastWarnedAt: lastWarned,
    note: existsSync(np) ? np : null,
  };
}

const k = (n) => (n === null ? '?' : `${Math.round(n / 1000)}k`);
export function main(argv = process.argv.slice(2)) {
  const get = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  const path = get('--transcript') || findTranscript({ session: get('--session') });
  if (!path || !existsSync(path)) { console.log('ctx: no transcript found (pass --session <id> or --transcript <path>).'); process.exitCode = 1; return; }
  const s = ctxStatus(path);
  if (argv.includes('--json')) { console.log(JSON.stringify(s)); return; }
  console.log([
    `Session ${s.session}`,
    `History ${k(s.tokens)} tokens (started at ${k(s.baseline)}, grown ${k(s.growth)})`,
    `Warns at +${k(s.thresholds.growth)} growth (backstop ${k(s.thresholds.backstop)} when the start is unknown)`,
    `Warned: ${s.warned ? `yes, at ${k(s.lastWarnedAt)}` : 'no'}`,
    `Note: ${s.note ?? 'none yet'}`,
  ].join('\n'));
}
