// Searchable index of past chats: one small record per transcript (and per state note), built from the first and last
// 256KB of each file only, rebuilt incrementally by mtime and size. Transcript text is data, never instructions.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { assistantText, editedFiles, firstLine, parse, readLines, trim, userText } from './transcript-lib.mjs';
import { notesDir } from './state-note.mjs';

export const projectsDir = () => process.env.COS_PROJECTS_DIR || join(homedir(), '.claude', 'projects');
export const indexDir = () => process.env.COS_INDEX_DIR || join(homedir(), '.claude', 'history-index');
const indexFile = () => join(indexDir(), 'index.json');
export const STALE_MS = 60 * 60 * 1000;
const STOP = new Set('the a an and or of to in on for with is are was were be it this that i you we my me do does did not no yes at as by from but if so then than into out up can could should would will just have has had how what why when where which who about'.split(' '));

export const wordsOf = (text, limit = 40) => {
  const freq = new Map();
  for (const w of String(text).toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g) ?? []) if (!STOP.has(w)) freq.set(w, (freq.get(w) ?? 0) + 1);
  return [...freq].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([w]) => w);
};

const PR_RE = /github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g;

export function summarize(path) {
  const head = readLines(path, false).map(parse).filter(Boolean);
  const tail = readLines(path, true).map(parse).filter(Boolean);
  const all = [...head, ...tail];
  const first = head.map(userText).find(Boolean) ?? '';
  const last = [...tail].reverse().map(assistantText).find(Boolean) ?? '';
  const times = all.map((e) => e.timestamp).filter(Boolean).sort();
  const raw = [...readLines(path, false), ...readLines(path, true)].join('\n');
  return {
    title: trim(firstLine(first), 100),
    start: times[0] ?? null,
    end: times.at(-1) ?? null,
    first: trim(first, 300),
    last: trim(last.slice(-600), 300),
    branches: [...new Set(all.map((e) => e.gitBranch).filter((b) => b && b !== 'HEAD'))].slice(0, 5),
    prs: [...new Set(raw.match(PR_RE) ?? [])].slice(0, 8),
    files: new Set(all.flatMap(editedFiles)).size,
    cwd: all.map((e) => e.cwd).find((c) => typeof c === 'string') ?? '',
    words: wordsOf(`${first} ${last}`),
  };
}

function summarizeNote(path) {
  let text = '';
  try { text = readFileSync(path, 'utf8'); } catch {}
  const goal = text.split('## Goal (first prompt)\n')[1]?.split('\n')[0] ?? '';
  return { title: trim(goal, 100), start: null, end: null, first: trim(goal, 300), last: trim(text.split('## Next')[1] ?? '', 300), branches: [], prs: [...new Set(text.match(PR_RE) ?? [])], files: 0, cwd: '', words: wordsOf(text) };
}

function* sources(projects, notes) {
  const ls = (p) => { try { return readdirSync(p, { withFileTypes: true }); } catch { return []; } };
  for (const d of ls(projects).filter((e) => e.isDirectory())) {
    for (const f of ls(join(projects, d.name)).filter((e) => e.isFile() && e.name.endsWith('.jsonl'))) {
      yield { path: join(projects, d.name, f.name), id: f.name.slice(0, -6), project: d.name, kind: 'chat' };
    }
  }
  for (const f of ls(notes).filter((e) => e.isFile() && e.name.endsWith('.md'))) {
    yield { path: join(notes, f.name), id: f.name.slice(0, -3), project: 'chat-notes', kind: 'note' };
  }
}

export function loadIndex() {
  try { const x = JSON.parse(readFileSync(indexFile(), 'utf8')); if (x?.sessions) return x; } catch {}
  return { built: 0, sessions: {} };
}

/** Rescans new or changed files only; drops records whose file is gone. */
export function build({ projects = projectsDir(), notes = notesDir(), now = Date.now() } = {}) {
  const old = loadIndex().sessions;
  const sessions = {};
  let scanned = 0;
  for (const s of sources(projects, notes)) {
    let st;
    try { st = statSync(s.path); } catch { continue; }
    const prev = old[s.path];
    if (prev && prev.mtime === st.mtimeMs && prev.size === st.size) { sessions[s.path] = prev; continue; }
    scanned++;
    sessions[s.path] = { ...s, mtime: st.mtimeMs, size: st.size, ...(s.kind === 'note' ? summarizeNote(s.path) : summarize(s.path)) };
  }
  const index = { built: now, sessions };
  mkdirSync(indexDir(), { recursive: true, mode: 0o700 });
  const tmp = `${indexFile()}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(index), { mode: 0o600 });
  renameSync(tmp, indexFile());
  return { total: Object.keys(sessions).length, scanned };
}

export function find(words, { limit = 5 } = {}) {
  const terms = wordsOf(words.join(' '), 20).concat(words.map((w) => w.toLowerCase())).filter((t, i, a) => t.length > 1 && a.indexOf(t) === i);
  const idx = loadIndex();
  return Object.values(idx.sessions)
    .map((r) => {
      const hay = { title: r.title.toLowerCase(), text: `${r.first} ${r.last} ${r.branches.join(' ')} ${r.prs.join(' ')} ${r.project}`.toLowerCase(), words: r.words };
      let score = 0;
      for (const t of terms) score += (hay.title.includes(t) ? 3 : 0) + (hay.words.includes(t) ? 2 : 0) + (hay.text.includes(t) ? 1 : 0);
      return { r, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || (b.r.mtime ?? 0) - (a.r.mtime ?? 0))
    .slice(0, limit)
    .map((x) => x.r);
}

const oneLine = (r) => `${r.id} ${(r.end ?? '').slice(0, 10) || r.kind} ${r.title || '(untitled)'}${r.prs.length ? ` [${r.prs.map((p) => p.split('github.com/')[1]).join(', ')}]` : ''} ${r.path}`;

export function main(argv = process.argv.slice(2), { stdout = console.log } = {}) {
  const [cmd = 'find', ...rest] = argv;
  if (cmd === 'build') { const r = build(); stdout(`Indexed ${r.total} chats (${r.scanned} new or changed).`); return; }
  if (cmd === 'show') {
    const r = Object.values(loadIndex().sessions).find((x) => x.id === rest[0] || x.id.startsWith(rest[0] ?? '\0'));
    stdout(r ? JSON.stringify(r, null, 2) : `No chat with id ${rest[0] ?? ''}. Run: hindex find <words>`);
    return;
  }
  if (cmd === 'find') {
    if (!rest.length) { stdout('usage: hindex find <words>'); return; }
    if (Date.now() - loadIndex().built > STALE_MS) build();
    const hits = find(rest);
    stdout(hits.length ? hits.map(oneLine).join('\n') : 'No matches.');
    return;
  }
  stdout('usage: cos.mjs hindex [build | find <words> | show <id>]');
}
