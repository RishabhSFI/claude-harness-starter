import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { checkLines, chatsFrom, findChat, loadConfig, main, parseEnv, redact, sendTelegram } from '../telegram.mjs';

const TOKEN = '123456:SECRET-token_abc';
const FILE = '/cfg/claude-harness/telegram.env';

/** An in-memory world: files by path with a mode, and a fetch that records and answers. */
function world({ env = `TELEGRAM_BOT_TOKEN=${TOKEN}\nTELEGRAM_CHAT_ID=42\n`, mode = 0o600, reply } = {}) {
  const w = { files: env === null ? {} : { [FILE]: { text: env, mode } }, calls: [], writes: [] };
  w.deps = {
    file: FILE,
    exists: (p) => p in w.files,
    mode: (p) => w.files[p].mode,
    read: (p) => w.files[p].text,
    write: (p, text) => { w.writes.push({ p, text }); w.files[p] = { text, mode: 0o600 }; },
    fetch: async (url, init) => {
      w.calls.push({ url, body: JSON.parse(init.body) });
      if (reply instanceof Error) throw reply;
      return { status: 200, json: async () => (typeof reply === 'function' ? reply(url, JSON.parse(init.body)) : reply ?? { ok: true, result: {} }) };
    },
  };
  return w;
}
const sink = () => { const s = { out: [], err: [] }; s.log = (x) => s.out.push(x); s.error = (x) => s.err.push(x); return s; };

describe('config', () => {
  test('parseEnv reads keys, quotes and comments', () => {
    assert.deepEqual(parseEnv('# c\nA=1\nexport B="two"\n\nC = \'3\'\nbad line'), { A: '1', B: 'two', C: '3' });
  });
  test('a group or world readable file is refused', () => {
    for (const mode of [0o640, 0o604, 0o644, 0o660]) assert.match(loadConfig(world({ mode }).deps).refused, /chmod 600/);
    assert.equal(loadConfig(world({ mode: 0o600 }).deps).refused, null);
    assert.equal(loadConfig(world({ mode: 0o400 }).deps).refused, null);
  });
});

describe('sendTelegram', () => {
  test('posts sendMessage with chat_id and text to the stored chat only', async () => {
    const w = world();
    assert.deepEqual(await sendTelegram('hello', w.deps), { ok: true });
    assert.equal(w.calls.length, 1);
    assert.equal(w.calls[0].url, `https://api.telegram.org/bot${TOKEN}/sendMessage`);
    assert.deepEqual(w.calls[0].body, { chat_id: '42', text: 'hello' });
  });
  test('refuses, with no network call, when no chat id is stored', async () => {
    const w = world({ env: `TELEGRAM_BOT_TOKEN=${TOKEN}\n` });
    const r = await sendTelegram('x', w.deps);
    assert.equal(r.ok, false);
    assert.match(r.error, /no chat id/);
    assert.equal(w.calls.length, 0);
  });
  test('refuses with no token, an open file, or empty text; none touch the network', async () => {
    for (const [w, re] of [[world({ env: null }), /no bot token/], [world({ mode: 0o644 }), /chmod 600/]]) {
      const r = await sendTelegram('x', w.deps);
      assert.match(r.error, re);
      assert.equal(w.calls.length, 0);
    }
    const w = world();
    assert.match((await sendTelegram('   ', w.deps)).error, /empty/);
    assert.equal(w.calls.length, 0);
  });
  test('long text is cut to the 4096 character limit', async () => {
    const w = world();
    await sendTelegram('a'.repeat(5000), w.deps);
    assert.equal(w.calls[0].body.text.length, 4096);
  });
  test('a cut never splits a surrogate pair', async () => {
    const w = world();
    await sendTelegram('a'.repeat(4095) + '\u{1F600}tail', w.deps);
    const sent = w.calls[0].body.text;
    assert.equal(sent, 'a'.repeat(4095));
    assert.ok(!/[\ud800-\udbff]$/.test(sent));
  });
  test('a failing fetch never puts the token in the error', async () => {
    const err = new Error(`request to https://api.telegram.org/bot${TOKEN}/sendMessage failed, reason: socket hang up (${TOKEN})`);
    const r = await sendTelegram('x', world({ reply: err }).deps);
    assert.equal(r.ok, false);
    assert.ok(!r.error.includes(TOKEN) && !r.error.includes('SECRET'), r.error);
    assert.match(r.error, /could not reach Telegram/);
  });
  test('an API refusal that echoes the token is redacted', async () => {
    const r = await sendTelegram('x', world({ reply: { ok: false, description: `Unauthorized for bot${TOKEN}` } }).deps);
    assert.ok(!r.error.includes('SECRET'), r.error);
    assert.match(r.error, /Unauthorized/);
  });
  test('a non-JSON answer is an error, not a throw', async () => {
    const w = world();
    w.deps.fetch = async () => ({ status: 502, json: async () => { throw new Error('bad json'); } });
    assert.match((await sendTelegram('x', w.deps)).error, /HTTP 502/);
  });
  test('redact removes the token and bot URLs', () => {
    assert.equal(redact(`a ${TOKEN} b`, TOKEN), 'a [redacted] b');
    assert.ok(!redact('https://x/bot999:ABC_def/y', null).includes('ABC_def'));
  });
});

describe('find-chat', () => {
  const upd = (...chats) => ({ ok: true, result: chats.map((c, i) => ({ update_id: i, message: { chat: c, text: 'hi' } })) });
  test('one private chat is stored with mode 600 and its name, not its id or the token, is said', async () => {
    const w = world({ env: `TELEGRAM_BOT_TOKEN=${TOKEN}\n`, reply: upd({ id: 99, type: 'private', first_name: 'Sam', username: 'sam_u' }, { id: 99, type: 'private', first_name: 'Sam', username: 'sam_u' }) });
    const r = await findChat(w.deps);
    assert.equal(r.ok, true);
    assert.match(r.message, /chat id saved for: Sam @sam_u/);
    assert.ok(!r.message.includes('99') && !r.message.includes('SECRET'));
    assert.equal(w.files[FILE].text, `TELEGRAM_BOT_TOKEN=${TOKEN}\nTELEGRAM_CHAT_ID=99\n`);
    assert.equal(w.files[FILE].mode, 0o600);
    assert.match(w.calls[0].url, /getUpdates$/);
    assert.deepEqual(w.calls[0].body.allowed_updates, ['message']);
  });
  test('a full page of updates refuses, since more may be waiting', async () => {
    const full = { ok: true, result: Array.from({ length: 100 }, (_, i) => ({ update_id: i, message: { chat: { id: 7, type: 'private' } } })) };
    const w = world({ env: `TELEGRAM_BOT_TOKEN=${TOKEN}\n`, reply: full });
    const r = await findChat(w.deps);
    assert.equal(r.ok, false);
    assert.match(r.message, /100 updates/);
    assert.equal(w.writes.length, 0);
    assert.equal(w.calls[0].body.limit, 100);
  });
  test('more than one distinct chat refuses and saves nothing', async () => {
    const w = world({ env: `TELEGRAM_BOT_TOKEN=${TOKEN}\n`, reply: upd({ id: 1, type: 'private' }, { id: 2, type: 'private' }) });
    const r = await findChat(w.deps);
    assert.equal(r.ok, false);
    assert.match(r.message, /2 different chats/);
    assert.equal(w.writes.length, 0);
  });
  test('no messages, a group chat, or a different stored id all refuse', async () => {
    for (const [reply, re, env] of [
      [upd(), /no messages/, undefined],
      [upd({ id: -5, type: 'group' }), /not a private chat/, undefined],
      [upd({ id: 9, type: 'private' }), /different chat id is already stored/, undefined],
    ]) {
      const w = world({ env: env ?? `TELEGRAM_BOT_TOKEN=${TOKEN}\n${re.source.includes('already') ? 'TELEGRAM_CHAT_ID=1\n' : ''}`, reply });
      const r = await findChat(w.deps);
      assert.equal(r.ok, false);
      assert.match(r.message, re);
      assert.equal(w.writes.length, 0);
    }
  });
  test('an open file is refused before any call', async () => {
    const w = world({ mode: 0o644 });
    assert.equal((await findChat(w.deps)).ok, false);
    assert.equal(w.calls.length, 0);
  });
  test('a failing fetch says nothing about the token', async () => {
    const r = await findChat(world({ reply: new Error(`boom ${TOKEN}`) }).deps);
    assert.ok(!r.message.includes('SECRET'));
  });
  test('chatsFrom ignores updates without a message', () => {
    assert.equal(chatsFrom([{ edited_message: {} }, null, { message: { chat: { id: 3, type: 'private' } } }]).size, 1);
  });
});

describe('check and the CLI', () => {
  test('check prints yes or no per piece and never a value', () => {
    const text = checkLines(world().deps).join('\n');
    assert.match(text, /bot token configured: yes/);
    assert.match(text, /chat id configured: yes/);
    assert.ok(!text.includes(TOKEN) && !text.includes('42'));
    assert.match(checkLines(world({ env: null }).deps).join('\n'), /secret file exists: no[\s\S]*token configured: no[\s\S]*chat id configured: no/);
    assert.match(checkLines(world({ mode: 0o644 }).deps).join('\n'), /mode 600.*: no[\s\S]*unknown/);
  });
  test('main: send, check, find-chat, usage, and exit codes', async () => {
    const w = world();
    let io = sink();
    assert.equal(await main(['send', 'two', 'words'], w.deps, io), 0);
    assert.equal(w.calls[0].body.text, 'two words');
    assert.deepEqual(io.out, ['sent']);
    io = sink();
    assert.equal(await main(['send'], w.deps, io), 1);
    assert.equal(await main(['check'], w.deps, sink()), 0);
    assert.equal(await main(['nope'], w.deps, sink()), 2);
    io = sink();
    assert.equal(await main(['send', 'x'], world({ reply: new Error(TOKEN) }).deps, io), 1);
    assert.ok(!io.err.join('').includes('SECRET'));
  });
});
