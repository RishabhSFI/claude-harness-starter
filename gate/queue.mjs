// Machine-wide queue for heavy runs (tests, gates), so many sessions don't all
// run them at once. A slot is a file in <stateDir>/slots; waiters are ticket
// files in <stateDir>/wait, served oldest first.
//
//   node gate/queue.mjs run -- <cmd...>   run cmd holding a slot
//   node gate/queue.mjs status            who holds slots, who waits
//
// Slots: env HARNESS_QUEUE_SLOTS, else ~/.claude/harness-queue.json
// {"slots":N}, else 1. State dir: env HARNESS_QUEUE_DIR, else
// ~/.claude/harness-queue. A child of a holder has HARNESS_QUEUE_HELD=1 and
// runs without taking a slot, so nested calls can't deadlock.

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_TIMEOUT_MS = 45 * 60_000;
// A slot held longer than this belongs to a hung run: it stops counting, so one stuck test cannot block every gate.
export const MAX_HOLD_MS = 90 * 60_000;
export const heldEnv = { HARNESS_QUEUE_HELD: "1" };

export class QueueTimeout extends Error {
  constructor(waitedMs) {
    super(`queue busy: waited ${Math.round(waitedMs / 1000)}s for a slot`);
    this.name = "QueueTimeout";
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };

function startOf(pid) {
  // Fixed locale and zone: the start string must read the same from any process.
  const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" } });
  return r.status === 0 ? r.stdout.trim() : "";
}

function alive(rec) {
  if (!rec || !rec.pid) return false;
  try { process.kill(rec.pid, 0); } catch (e) { if (e.code !== "EPERM") return false; }
  if (!rec.start) return true;
  const now = startOf(rec.pid);
  return !now || now === rec.start;
}

export function queueDir(stateDir) {
  return stateDir || process.env.HARNESS_QUEUE_DIR || join(homedir(), ".claude", "harness-queue");
}

export function slotCount(slots) {
  if (Number.isInteger(slots) && slots > 0) return slots;
  const fromEnv = Number(process.env.HARNESS_QUEUE_SLOTS);
  if (Number.isInteger(fromEnv) && fromEnv > 0) return fromEnv;
  const fromFile = Number(readJson(join(homedir(), ".claude", "harness-queue.json"))?.slots);
  return Number.isInteger(fromFile) && fromFile > 0 ? fromFile : 1;
}

function paths(stateDir) {
  const root = queueDir(stateDir);
  const slotsDir = join(root, "slots");
  const waitDir = join(root, "wait");
  mkdirSync(slotsDir, { recursive: true });
  mkdirSync(waitDir, { recursive: true });
  return { slotsDir, waitDir };
}

// Drop files whose owner died. The rename makes two cleaners agree on one winner.
function sweep(dir, maxAgeMs = Infinity) {
  const live = [];
  for (const f of readdirSync(dir).sort()) {
    if (f.includes(".dead")) { rmSync(join(dir, f), { force: true }); continue; }
    const rec = readJson(join(dir, f));
    if (rec && alive(rec)) {
      if (Date.now() - rec.at > maxAgeMs) { rmSync(join(dir, f), { force: true }); continue; } // the hung run's own cleanup is then a no-op
      live.push({ file: f, ...rec });
      continue;
    }
    if (rec === null) { // half-written file: leave it a moment
      try { if (Date.now() - statSync(join(dir, f)).mtimeMs < 5000) continue; } catch { continue; }
    }
    try { renameSync(join(dir, f), join(dir, `${f}.dead-${process.pid}`)); rmSync(join(dir, `${f}.dead-${process.pid}`), { force: true }); } catch {}
  }
  return live;
}

const cleanups = new Set();
process.on("exit", () => { for (const c of cleanups) try { c(); } catch {} });

/**
 * Run fn while holding a slot. opts: name, dir, slots, stateDir, pollMs,
 * timeoutMs (default 45 min), onTimeout ("run" warns and runs anyway,
 * "fail" throws QueueTimeout), onWait({ahead, waitedMs}) (default: a stderr
 * line at most every 30s).
 */
export async function withSlot(fn, opts = {}) {
  if (process.env.HARNESS_QUEUE_HELD === "1") return fn();
  const { name = "run", dir = process.cwd(), pollMs = 1000, timeoutMs = DEFAULT_TIMEOUT_MS, onTimeout = "run" } = opts;
  const n = slotCount(opts.slots);
  const { slotsDir, waitDir } = paths(opts.stateDir);
  const me = { pid: process.pid, start: startOf(process.pid), name, dir, at: Date.now() };
  const ticket = `${String(me.at).padStart(15, "0")}-${String(me.pid).padStart(8, "0")}-${Math.random().toString(36).slice(2, 8)}.json`;
  const ticketFile = join(waitDir, ticket);
  let slotFile = null;
  const release = () => {
    rmSync(ticketFile, { force: true });
    if (slotFile && readJson(slotFile)?.pid === process.pid) rmSync(slotFile, { force: true }); // not a slot reissued after a max-hold expiry
    slotFile = null;
  };
  cleanups.add(release);
  writeFileSync(ticketFile, JSON.stringify(me));

  const began = Date.now();
  let lastNote = 0;
  const warn = opts.onWait || (({ ahead }) => process.stderr.write(`queue: behind ${ahead}, waiting for a slot (${name})\n`));
  try {
    for (;;) {
      const holders = sweep(slotsDir, MAX_HOLD_MS);
      const waiters = sweep(waitDir);
      const first = waiters[0]?.file === ticket;
      if (first && holders.length < n) {
        for (let i = 0; i < n && !slotFile; i++) {
          const f = join(slotsDir, `slot-${i}.json`);
          try { writeFileSync(f, JSON.stringify({ ...me, at: Date.now() }), { flag: "wx" }); slotFile = f; } catch {} // the hold clock starts now, not when the wait began
        }
        if (slotFile) break;
      }
      const waitedMs = Date.now() - began;
      if (waitedMs >= timeoutMs) {
        if (onTimeout === "fail") throw new QueueTimeout(waitedMs);
        process.stderr.write(`queue: waited ${Math.round(waitedMs / 1000)}s, running without a slot (${name})\n`);
        break;
      }
      if (Date.now() - lastNote >= 30_000) {
        lastNote = Date.now();
        const ahead = holders.length + Math.max(0, waiters.findIndex((w) => w.file === ticket));
        warn({ ahead, waitedMs });
      }
      await sleep(pollMs);
    }
    rmSync(ticketFile, { force: true });
    return await fn();
  } finally {
    release();
    cleanups.delete(release);
  }
}

export function status(opts = {}) {
  const { slotsDir, waitDir } = paths(opts.stateDir);
  return { slots: slotCount(opts.slots), holders: sweep(slotsDir), waiters: sweep(waitDir) };
}

let forward = null;
function runCli(cmd) {
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => (forward ? forward(sig) : process.exit(128 + (sig === "SIGINT" ? 2 : 15))));
  return withSlot(
    () => new Promise((done) => {
      const child = spawn(cmd[0], cmd.slice(1), { stdio: "inherit", env: { ...process.env, ...heldEnv } });
      forward = (sig) => child.kill(sig);
      child.on("error", (e) => { process.stderr.write(`queue: ${e.message}\n`); done(127); });
      child.on("close", (code, sig) => done(code ?? (sig ? 128 + (sig === "SIGINT" ? 2 : 15) : 1)));
    }),
    { name: cmd.join(" ").slice(0, 80) },
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [verb, ...rest] = process.argv.slice(2);
  if (verb === "run") {
    const cmd = rest[0] === "--" ? rest.slice(1) : rest;
    if (!cmd.length) { console.error("usage: queue.mjs run -- <cmd...>"); process.exit(2); }
    process.exit(await runCli(cmd));
  } else if (verb === "status") {
    const s = status();
    const age = (r) => `${Math.round((Date.now() - r.at) / 1000)}s`;
    console.log(`slots: ${s.holders.length}/${s.slots} in use`);
    for (const h of s.holders) console.log(`  running  pid ${h.pid}  ${age(h)}  ${h.name}  (${h.dir})`);
    s.waiters.forEach((w, i) => console.log(`  waiting ${i + 1}  pid ${w.pid}  ${age(w)}  ${w.name}  (${w.dir})`));
    if (!s.holders.length && !s.waiters.length) console.log("  idle");
  } else {
    console.error("usage: queue.mjs run -- <cmd...> | status");
    process.exit(2);
  }
}
