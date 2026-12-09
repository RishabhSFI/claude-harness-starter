// `cos.mjs startup`: what loads into every session before the owner types anything, in bytes and rough tokens
// (chars / 4), and which of it changes from session to session (which breaks prompt caching).
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF = dirname(fileURLToPath(import.meta.url));
export const approxTokens = (s) => Math.ceil(s.length / 4);

const VARYING = [
  ['date', /\b20\d\d-\d\d-\d\d\b/],
  ['timestamp', /\b\d{2}:\d{2}:\d{2}\b/],
  ['session id', /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i],
  ['temp path', /\/(?:private\/)?(?:tmp|var\/folders)\/\S+/],
  ['per-prompt route note', /looks like .+ work \(/],
];
export const varying = (text) => VARYING.filter(([, re]) => re.test(text)).map(([name]) => name);

const read = (p) => { try { return readFileSync(p, 'utf8'); } catch { return ''; } };

/** CLAUDE.md text with its `@path` imports inlined one level deep. */
export function withImports(path, home) {
  const text = read(path);
  return text.replace(/^@(\S+)\s*$/gm, (_, ref) => read(resolve(ref.startsWith('~') ? join(home, ref.slice(1)) : join(dirname(path), ref))));
}

/** The frontmatter block of a markdown file (what a skill or agent listing carries). */
export const frontmatter = (text) => text.match(/^---\n([\s\S]*?)\n---/)?.[0] ?? '';

export function measure({ claudeDir = join(homedir(), '.claude'), home = homedir(), cosPath = join(SELF, 'cos.mjs'), cwd = process.cwd() } = {}) {
  const items = [];
  const add = (name, text) => items.push({ name, bytes: Buffer.byteLength(text), tokens: approxTokens(text), varies: varying(text) });
  add('CLAUDE.md + imports', withImports(join(claudeDir, 'CLAUDE.md'), home));
  const mem = join(claudeDir, 'projects');
  let memory = '';
  try {
    const dir = readdirSync(mem).find((d) => existsSync(join(mem, d, 'memory', 'MEMORY.md')) && cwd.replace(/[^A-Za-z0-9-]/g, '-') === d);
    if (dir) memory = read(join(mem, dir, 'memory', 'MEMORY.md'));
  } catch {}
  add('MEMORY.md index', memory);
  const front = (sub, file) => {
    let out = '';
    try {
      for (const d of readdirSync(join(claudeDir, sub), { withFileTypes: true })) {
        out += frontmatter(read(sub === 'skills' ? join(claudeDir, sub, d.name, file) : join(claudeDir, sub, d.name))) + '\n';
      }
    } catch {}
    return out;
  };
  add('skill descriptions', front('skills', 'SKILL.md'));
  add('agent descriptions', front('agents'));
  const r = spawnSync('node', [cosPath, 'hook'], { input: JSON.stringify({ cwd, prompt: 'status of everything', session_id: 'sample' }), encoding: 'utf8', timeout: 5000, env: { ...process.env, COS_SIZE_STATE_DIR: join(claudeDir, '.startup-sample') } });
  add('cos hook (sample prompt)', r.stdout ?? '');
  const total = items.reduce((a, i) => ({ bytes: a.bytes + i.bytes, tokens: a.tokens + i.tokens }), { bytes: 0, tokens: 0 });
  return { items, total };
}

export function main(argv = process.argv.slice(2)) {
  const i = argv.indexOf('--claude-dir');
  const m = measure(i >= 0 ? { claudeDir: resolve(argv[i + 1]) } : {});
  if (argv.includes('--json')) { console.log(JSON.stringify(m)); return; }
  for (const it of m.items) console.log(`${it.name.padEnd(26)} ${String(it.bytes).padStart(6)} B  ~${String(it.tokens).padStart(5)} tok${it.varies.length ? `   VARIES: ${it.varies.join(', ')}` : ''}`);
  console.log(`${'Total'.padEnd(26)} ${String(m.total.bytes).padStart(6)} B  ~${String(m.total.tokens).padStart(5)} tok`);
}
