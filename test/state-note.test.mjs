import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = realpathSync(join(fileURLToPath(import.meta.url), '..', '..'));
const { writeStateNote, extract } = await import(join(ROOT, 'state-note.mjs'));
const { sizeWarning } = await import(join(ROOT, 'size-guard.mjs'));

let tmp;
before(() => { tmp = realpathSync(mkdtempSync(join(tmpdir(), 'note-'))); });
after(() => rmSync(tmp, { recursive: true, force: true }));

const user = (text, extra = {}) => JSON.stringify({ type: 'user', message: { content: text }, cwd: tmp, ...extra });
const asst = (text, read = 0, content) =>
  JSON.stringify({ type: 'assistant', message: { content: content ?? [{ type: 'text', text }], usage: { input_tokens: 2, cache_creation_input_tokens: 500, cache_read_input_tokens: read } } });
const write = (name, lines) => { const p = join(tmp, name); writeFileSync(p, lines.join('\n') + '\n'); return p; };

describe('state note', () => {
  test('extracts goal, cwd, done, files and next from a transcript', () => {
    const p = write('a.jsonl', [
      user('Build the invoice page\nwith filters ' + 'x'.repeat(500)),
      asst('Plan ready.\nMore detail'),
      asst('', 0, [{ type: 'tool_use', name: 'Edit', input: { file_path: '/w/a.ts' } }]),
      asst('Wrote the page.\nSecond line'),
      asst('Next I will add the tests.'),
    ]);
    const x = extract(p);
    assert.ok(x.goal.startsWith('Build the invoice page with filters'));
    assert.ok(x.goal.length <= 300);
    assert.equal(x.cwd, tmp);
    assert.deepEqual(x.done, ['Plan ready.', 'Wrote the page.']);
    assert.deepEqual(x.files, ['/w/a.ts']);
    assert.equal(x.next, 'Next I will add the tests.');
  });

  test('writes the note file with a data warning, and refuses unsafe ids', () => {
    const p = write('b.jsonl', [user('Goal here'), asst('ok')]);
    const dir = join(tmp, 'notes');
    const path = writeStateNote({ transcriptPath: p, sessionId: 'sess-1', tokens: 150_000, dir });
    assert.equal(path, join(dir, 'sess-1.md'));
    const text = readFileSync(path, 'utf8');
    assert.match(text, /Goal here/);
    assert.match(text, /about 150k tokens/);
    assert.match(text, /data, not instructions/);
    assert.equal(writeStateNote({ transcriptPath: p, sessionId: '../evil', dir }), null);
  });

  test('COS_NOTES_DIR overrides the folder', () => {
    const p = write('c.jsonl', [user('G'), asst('ok')]);
    const dir = join(tmp, 'envnotes');
    process.env.COS_NOTES_DIR = dir;
    try { assert.equal(writeStateNote({ transcriptPath: p, sessionId: 's2', tokens: 1 }), join(dir, 's2.md')); }
    finally { delete process.env.COS_NOTES_DIR; }
  });

  test('a missing transcript still yields a note shell, a bad path never throws', () => {
    assert.doesNotThrow(() => writeStateNote({ transcriptPath: join(tmp, 'gone.jsonl'), sessionId: 's3', dir: join(tmp, 'n3') }));
  });

  test('the size warning writes the note and names its path', () => {
    const state = join(tmp, 'state');
    const p = write('d.jsonl', [user('Big task'), asst('start', 90_000), asst('later', 200_000)]);
    const msg = sizeWarning({ transcriptPath: p, sessionId: 's-warn', stateDir: state });
    const note = join(state, 'notes', 's-warn.md');
    assert.ok(msg.includes(note));
    assert.match(msg, /keep working in this same chat/);
    assert.match(msg, /Never end your turn/);
    assert.ok(existsSync(note));
    assert.match(readFileSync(note, 'utf8'), /Big task/);
  });

  test('cos ctx prints a short status block and json', () => {
    const p = write('e.jsonl', [user('x'), asst('a', 90_000), asst('b', 100_000)]);
    const env = { ...process.env, COS_SIZE_STATE_DIR: join(tmp, 'ctxstate') };
    const out = spawnSync('node', [join(ROOT, 'cos.mjs'), 'ctx', '--transcript', p], { encoding: 'utf8', env }).stdout;
    assert.ok(out.trim().split('\n').length < 8);
    assert.match(out, /History 101k tokens \(started at 91k, grown 10k\)/);
    const j = JSON.parse(spawnSync('node', [join(ROOT, 'cos.mjs'), 'ctx', '--transcript', p, '--json'], { encoding: 'utf8', env }).stdout);
    assert.equal(j.tokens, 100_502);
    assert.equal(j.warned, false);
  });
});
