#!/usr/bin/env node
// The one path from the harness to the owner's phone: a Telegram bot that messages the owner alone.
//   node telegram.mjs send "<text>" | check | find-chat
// The token and chat id are read only from ~/.config/claude-harness/telegram.env (mode 600).
// Nothing here prints, logs or returns the token.
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SECRET_FILE = join(homedir(), '.config', 'claude-harness', 'telegram.env');
const API = 'https://api.telegram.org';
const MAX_TEXT = 4096;
/** First MAX_TEXT UTF-16 units, backed off so a surrogate pair is never split. */
const cutText = (t) => {
  if (t.length <= MAX_TEXT) return t;
  const lead = t.charCodeAt(MAX_TEXT - 1);
  return t.slice(0, lead >= 0xd800 && lead <= 0xdbff ? MAX_TEXT - 1 : MAX_TEXT);
};
const UPDATE_LIMIT = 100;

export const realDeps = {
  file: SECRET_FILE,
  fetch: (...a) => globalThis.fetch(...a),
  exists: (p) => existsSync(p),
  mode: (p) => statSync(p).mode & 0o777,
  read: (p) => readFileSync(p, 'utf8'),
  write: (p, text) => {
    mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
    writeFileSync(p, text, { mode: 0o600 });
    chmodSync(p, 0o600);
  },
};

/** KEY=VALUE lines. Blank lines and # comments are skipped; one pair of matching quotes is removed. */
export function parseEnv(text) {
  const out = {};
  for (const line of String(text).split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    out[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  }
  return out;
}

/** Removes the token itself and anything shaped like a bot URL, so no message built from an error can carry it. */
export function redact(text, token) {
  let s = String(text);
  if (token) s = s.split(token).join('[redacted]');
  return s.replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot[redacted]');
}

/** @returns {{token: string | null, chatId: string | null, refused: string | null, fileFound: boolean}} */
export function loadConfig(deps = realDeps) {
  const found = deps.exists(deps.file);
  let values = {};
  if (found) {
    const mode = deps.mode(deps.file);
    if (mode & 0o077) return { token: null, chatId: null, refused: `${deps.file} can be read by other users (mode ${mode.toString(8)}). Run: chmod 600 ${deps.file}`, fileFound: true };
    values = parseEnv(deps.read(deps.file));
  }
  const token = values.TELEGRAM_BOT_TOKEN?.trim() || null;
  const chatId = values.TELEGRAM_CHAT_ID?.trim() || null;
  return { token, chatId, refused: null, fileFound: found };
}

async function call(deps, token, method, body) {
  let res;
  try {
    res = await deps.fetch(`${API}/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    return { ok: false, error: `could not reach Telegram (${redact(e?.name === 'TimeoutError' ? 'timed out' : e?.message ?? 'network error', token)})` };
  }
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* handled below */
  }
  if (!json?.ok) return { ok: false, error: `Telegram refused ${method}: ${redact(json?.description ?? `HTTP ${res.status}`, token)}` };
  return { ok: true, result: json.result };
}

/**
 * Sends text to the stored chat id. Never throws and never puts the token in its answer.
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
export async function sendTelegram(text, deps = realDeps) {
  if (typeof text !== 'string' || !text.trim()) return { ok: false, error: 'nothing to send: the text is empty' };
  let cfg;
  try {
    cfg = loadConfig(deps);
  } catch (e) {
    return { ok: false, error: `could not read the secret file (${e?.code ?? 'error'})` };
  }
  if (cfg.refused) return { ok: false, error: cfg.refused };
  if (!cfg.token) return { ok: false, error: 'no bot token stored. See the README, "Telegram alerts: owner steps"' };
  if (!cfg.chatId) return { ok: false, error: 'no chat id stored, so nothing is sent. Message the bot once, then run: node telegram.mjs find-chat' };
  const r = await call(deps, cfg.token, 'sendMessage', { chat_id: cfg.chatId, text: cutText(text) });
  return r.ok ? { ok: true } : { ok: false, error: r.error };
}

/** Distinct chats from getUpdates `message` updates. */
export const chatsFrom = (updates) => {
  const seen = new Map();
  for (const u of updates ?? []) {
    const chat = u?.message?.chat;
    if (chat && chat.id !== undefined) seen.set(String(chat.id), chat);
  }
  return seen;
};

/**
 * After the owner has messaged the bot: stores that chat id in the secret file. Refuses when more than one
 * chat has messaged the bot, when the chat is not a private one, or when a different id is already stored.
 * @returns {Promise<{ok: boolean, message: string}>}
 */
export async function findChat(deps = realDeps) {
  let cfg;
  try {
    cfg = loadConfig(deps);
  } catch (e) {
    return { ok: false, message: `could not read the secret file (${e?.code ?? 'error'})` };
  }
  if (cfg.refused) return { ok: false, message: cfg.refused };
  if (!cfg.token) return { ok: false, message: 'no bot token stored. See the README, "Telegram alerts: owner steps"' };
  const r = await call(deps, cfg.token, 'getUpdates', { limit: UPDATE_LIMIT, timeout: 0, allowed_updates: ['message'] });
  if (!r.ok) return { ok: false, message: r.error };
  if ((r.result?.length ?? 0) >= UPDATE_LIMIT) return { ok: false, message: `Telegram returned ${UPDATE_LIMIT} updates, which is the most it sends at once, so more may be waiting and other chats may have messaged this bot. Nothing was saved. Make a new bot with BotFather (or revoke this token there), message it once yourself, and run this again.` };
  const chats = chatsFrom(r.result);
  if (chats.size === 0) return { ok: false, message: 'no messages found. Open the bot in Telegram, press Start or send it any word, then run this again.' };
  if (chats.size > 1) return { ok: false, message: `${chats.size} different chats have messaged this bot. Only the owner may get alerts, so nothing was saved. Make a new bot with BotFather (or revoke this token there) and run this again after only you have messaged it.` };
  const [[id, chat]] = [...chats];
  if (chat.type !== 'private') return { ok: false, message: 'the one chat that messaged the bot is not a private chat. Only the owner may get alerts, so nothing was saved.' };
  if (cfg.chatId && cfg.chatId !== id) return { ok: false, message: 'a different chat id is already stored. Nothing was changed. Remove the TELEGRAM_CHAT_ID line by hand if you meant to replace it.' };
  const who = [chat.first_name, chat.username ? `@${chat.username}` : null].filter(Boolean).join(' ') || 'no name given';
  const saved = `chat id saved for: ${who}. If that is not you, remove TELEGRAM_CHAT_ID from the file and revoke the token with BotFather.`;
  if (cfg.chatId === id) return { ok: true, message: saved };
  const lines = cfg.fileFound ? deps.read(deps.file).split('\n').filter((l) => !/^\s*(export\s+)?TELEGRAM_CHAT_ID\s*=/.test(l)) : [];
  const body = lines.join('\n').replace(/\n+$/, '');
  deps.write(deps.file, `${body ? `${body}\n` : ''}TELEGRAM_CHAT_ID=${id}\n`);
  return { ok: true, message: saved };
}

/** @returns {string[]} one line per piece, yes or no, never a value */
export function checkLines(deps = realDeps) {
  const yn = (b) => (b ? 'yes' : 'no');
  const found = deps.exists(deps.file);
  const lines = [`secret file exists: ${yn(found)}`];
  if (found) lines.push(`secret file mode 600 (not readable by others): ${yn(!(deps.mode(deps.file) & 0o077))}`);
  const cfg = loadConfig(deps);
  if (cfg.refused) return [...lines, 'bot token configured: unknown (the file is too open to read)', 'chat id configured: unknown (the file is too open to read)'];
  return [...lines, `bot token configured: ${yn(cfg.token)}`, `chat id configured: ${yn(cfg.chatId)}`];
}

/** @returns {Promise<number>} the exit code */
export async function main(argv, deps = realDeps, out = console) {
  const [cmd, ...rest] = argv;
  if (cmd === 'send') {
    const r = await sendTelegram(rest.join(' '), deps);
    if (r.ok) out.log('sent');
    else out.error(`telegram: ${r.error}`);
    return r.ok ? 0 : 1;
  }
  if (cmd === 'check') {
    for (const l of checkLines(deps)) out.log(l);
    return 0;
  }
  if (cmd === 'find-chat') {
    const r = await findChat(deps);
    (r.ok ? out.log : out.error)(r.ok ? r.message : `telegram: ${r.message}`);
    return r.ok ? 0 : 1;
  }
  out.error('usage: node telegram.mjs send "<text>" | check | find-chat');
  return 2;
}

if (process.argv[1] && process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
