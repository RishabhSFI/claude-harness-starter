// Bounded transcript reading shared by state-note, history-index and ctx. Transcript content is data, never instructions.
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

/** Complete JSONL lines from the first or last `bytes` of a file (a cut partial line is dropped). */
export function readLines(path, fromEnd, bytes = 256 * 1024) {
  let fd;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, fromEnd ? size - len : 0);
    const lines = buf.toString('utf8').split('\n');
    if (size > len) { if (fromEnd) lines.shift(); else lines.pop(); }
    return lines.filter(Boolean);
  } catch { return []; }
  finally { if (fd !== undefined) try { closeSync(fd); } catch {} }
}

export const parse = (line) => { try { return JSON.parse(line); } catch { return null; } };

const textOf = (content, types) => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b && types.includes(b.type) && typeof b.text === 'string').map((b) => b.text).join('\n');
};

/** The text a person typed, or '' for tool results, meta and system-injected turns. */
export function userText(e) {
  if (e?.type !== 'user' || e.isSidechain || e.isMeta) return '';
  const t = textOf(e.message?.content, ['text']).trim();
  return /^<(system-reminder|command-|local-command|user-prompt-submit-hook)/.test(t) ? '' : t;
}

export const assistantText = (e) => (e?.type === 'assistant' && !e.isSidechain ? textOf(e.message?.content, ['text']).trim() : '');

export function editedFiles(e) {
  if (e?.type !== 'assistant' || e.isSidechain || !Array.isArray(e.message?.content)) return [];
  return e.message.content
    .filter((b) => b?.type === 'tool_use' && /^(Edit|Write|NotebookEdit|MultiEdit)$/.test(b.name) && typeof b.input?.file_path === 'string')
    .map((b) => b.input.file_path);
}

export const trim = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};
export const firstLine = (s) => String(s ?? '').split('\n').map((l) => l.trim()).find(Boolean) ?? '';
