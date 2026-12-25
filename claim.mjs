import { existsSync, appendFileSync, readFileSync, rmdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { canonicalItem, legacyConflict, liveClaims, repoAliases, sharedQueue } from './coord.mjs';

const prefixes = { cos: ['claude/'], agy: ['agy/', 'task/'], codex: ['codex/'] };

function claim(owner, raw, branch, state = 'working') {
  if (!Object.hasOwn(prefixes, owner) || !/^[\w.-]+:[\w.#/-]+$/.test(raw ?? '') ||
      !/^[\x21-\x7e]+$/.test(branch) || !prefixes[owner].some(prefix => branch?.startsWith(prefix)) || !['working', 'released'].includes(state)) {
    throw Error('Usage: node claim.mjs cos|agy|codex repo:item branch [working|released] with an owned branch');
  }
  execFileSync('git', ['check-ref-format', 'refs/heads/' + branch]);
  const file = sharedQueue(import.meta.dirname);
  const root = dirname(dirname(dirname(file)));
  const registry = join(root, 'projects.json');
  let aliases;
  try {
    aliases = repoAliases(existsSync(registry) ? JSON.parse(readFileSync(registry, 'utf8')).projects : []);
  } catch {
    throw Error('Cannot read project registry: ' + registry);
  }
  const item = canonicalItem(raw, aliases);
  const sameBranch = c => c.branch.toLowerCase() === branch.toLowerCase();
  // SQLite releases the exclusive lock even on SIGKILL.
  const database = join(root, '.git', 'claims.sqlite');
  const lock = file + '.lock';
  let db;
  try {
    db = new DatabaseSync(database, { timeout: 1500 });
    db.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    db?.close();
    throw Error((error.errcode === 5 ? 'Queue busy. Retry shortly. ' : 'Cannot lock database: ') + database);
  }
  try {
    const old = statSync(lock, { throwIfNoEntry: false });
    if (old) {
      if (!old.isDirectory() || Date.now() - old.mtimeMs < 300000) throw Error('Legacy queue lock present. Retry shortly. ' + lock);
      rmdirSync(lock);
    }
    const text = readFileSync(file, 'utf8');
    const now = new Date();
    const claims = liveClaims(text, now, aliases);
    const same = claims.find(c => c.item === item && sameBranch(c) && c.owner === owner);
    if (state === 'released' && !same) throw Error('No matching live claim to release');
    if (state === 'working') {
      const conflict = claims.find(c => c !== same && (c.item === item ||
        (sameBranch(c) && c.item.split(':')[0] === item.split(':')[0])));
      if (conflict) throw Error('Already claimed by ' + conflict.owner + ' on ' + conflict.branch);
      if (legacyConflict(text, item, branch, now, aliases, owner)) throw Error('Recent legacy queue entry matches. Check ownership before starting.');
    }
    const line = '- ' + now.toISOString() + ' ' + [owner, item, branch, state].join(' | ');
    appendFileSync(file, (text.endsWith('\n') ? '' : '\n') + line + '\n');
    console.log(line);
  } finally {
    db.close();
  }
}

try {
  claim(...process.argv.slice(2));
} catch (error) {
  console.error('claim:', error.message);
  process.exitCode = 1;
}
