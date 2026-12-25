// Machine-wide queue for heavy runs (tests, gates), so many sessions don't all
// run them at once. A holder is a file in <stateDir>/slots; waiters are ticket
// files in <stateDir>/wait, served oldest first. Each job's file name is unique
// and never reused, so removing a dead job's file can't hit another job.
//
// A live holder keeps its slot, however long it runs. Status and the waiting
// line show its pid. If a `run` job is stuck, `kill <pid>` stops its command and
// that command's children, and the slot is free when they have ended. After 1
// second the job prints the pids still running: `kill -9` those, never <pid>.
// A gate ends when its step ends: stop the step (`pgrep -P <pid>`) and the
// step's children.
//
//   node gate/queue.mjs run -- <cmd...>   run cmd holding a slot
//   node gate/queue.mjs status            who holds slots, who waits
//
// Slots: env HARNESS_QUEUE_SLOTS, else ~/.claude/harness-queue.json
// {"slots":N}, else 1. State dir: env HARNESS_QUEUE_DIR, else
// ~/.claude/harness-queue. A child of a holder has HARNESS_QUEUE_HELD=1 and
// runs without taking a slot, so nested calls can't deadlock.

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { constants, homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const heldEnv = { HARNESS_QUEUE_HELD: "1" };

export class QueueTimeout extends Error {
  constructor(waitedMs) {
    super(`queue busy: waited ${Math.round(waitedMs / 1000)}s for a slot`);
    this.name = "QueueTimeout";
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };

function ps(...args) {
  // Fixed locale and zone: the start string must read the same from any process.
  const r = spawnSync("ps", args, { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" } });
  return r.status === 0 ? r.stdout : "";
}

const startOf = (pid) => ps("-o", "lstart=", "-p", String(pid)).trim();

function alive(rec) {
  if (!rec || !rec.pid) return false;
  try { process.kill(rec.pid, 0); } catch (e) { if (e.code !== "EPERM") return false; }
  if (!rec.start) return true;
  const now = startOf(rec.pid);
  return !now || now === rec.start;
}

function treeOf(isRoot) {
  const all = [...ps("-A", "-o", "pid=,ppid=,lstart=").matchAll(/^ *(\d+) +(\d+) +(.*\S)/gm)].map(([, pid, ppid, start]) => ({ pid: Number(pid), ppid: Number(ppid), start }));
  if (!all.length) return null;
  const tree = all.filter(isRoot);
  for (const { pid } of tree) tree.push(...all.filter((p) => p.ppid === pid && !tree.includes(p)));
  return tree;
}

const signalCode = (sig) => 128 + constants.signals[sig];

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

const olderVersionReusesName = (file) => file.startsWith("slot-");

function sweep(dir) {
  const live = [];
  for (const f of readdirSync(dir).sort()) {
    const rec = readJson(join(dir, f));
    if (!rec) continue;
    if (alive(rec)) live.push({ file: f, ...rec });
    else if (!olderVersionReusesName(f)) rmSync(join(dir, f), { force: true });
  }
  return live;
}

const cleanups = new Set();
process.on("exit", () => { for (const c of cleanups) try { c(); } catch {} });

/**
 * Run fn while holding a slot. opts: name, dir, slots, stateDir, pollMs,
 * timeoutMs (default none; past it, throws QueueTimeout), since (when this job
 * first queued, to keep that place on a retry), onWait({ahead, holders,
 * waiters, waitedMs}) (default: a stderr line at most every 30s).
 */
export async function withSlot(fn, opts = {}) {
  if (process.env.HARNESS_QUEUE_HELD === "1") return fn();
  const { name = "run", dir = process.cwd(), pollMs = 1000, timeoutMs = Infinity, since = Date.now() } = opts;
  const n = slotCount(opts.slots);
  const { slotsDir, waitDir } = paths(opts.stateDir);
  const me = { pid: process.pid, start: startOf(process.pid), name, dir, at: since };
  const jobFile = `${String(me.at).padStart(15, "0")}-${String(me.pid).padStart(8, "0")}-${Math.random().toString(36).slice(2, 8)}.json`;
  const waitFile = join(waitDir, jobFile);
  const slotFile = join(slotsDir, jobFile);
  const release = () => {
    rmSync(waitFile, { force: true });
    rmSync(slotFile, { force: true });
  };
  cleanups.add(release);
  writeFileSync(waitFile, JSON.stringify(me));

  const began = Date.now();
  let lastNote = 0;
  const warn = opts.onWait || (({ ahead, holders, waiters }) => {
    const running = holders.map((h) => `pid ${h.pid} for ${Math.round((Date.now() - h.at) / 60_000)} min, ${h.name}`);
    process.stderr.write(`queue: behind ${ahead}, waiting for a slot (${name}). Running: ${running.join("; ") || `none, first in line is pid ${waiters[0]?.pid}`}\n`);
  });
  try {
    for (;;) {
      const waiters = sweep(waitDir);
      const first = waiters[0]?.file === jobFile;
      const holders = sweep(slotsDir);
      if (first && holders.length < n) {
        writeFileSync(slotFile, JSON.stringify({ ...me, at: Date.now() }));
        // Two waiters can both see a free slot. Each writes its claim before it counts, so the last one sees too many.
        if (sweep(slotsDir).length <= n) break;
        rmSync(slotFile, { force: true });
      }
      const waitedMs = Date.now() - began;
      if (waitedMs >= timeoutMs) throw new QueueTimeout(waitedMs);
      if (Date.now() - lastNote >= 30_000) {
        lastNote = Date.now();
        const ahead = holders.length + Math.max(0, waiters.findIndex((w) => w.file === jobFile));
        warn({ ahead, holders, waiters, waitedMs });
      }
      await sleep(pollMs);
    }
    rmSync(waitFile, { force: true });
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
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => (forward ? forward(sig) : process.exit(signalCode(sig))));
  return withSlot(
    () => new Promise((done) => {
      const child = spawn(cmd[0], cmd.slice(1), { stdio: "inherit", env: { ...process.env, ...heldEnv } });
      process.stderr.on("error", () => {}); // a closed pipe must not end this process, and free the slot, before the command ends
      let stopped;
      forward = (sig, tries = 3) => {
        const tree = treeOf((p) => (stopped ? stopped.some((s) => s.pid === p.pid && s.start === p.start) : p.pid === child.pid));
        if (!tree && tries > 1) return setTimeout(forward, 1000, sig, tries - 1);
        if (!tree) {
          if (child.kill(sig)) process.stderr.write(`queue: \`ps\` fails, so only pid ${child.pid} got the stop, not its children. To force it: kill -9 ${child.pid} (not ${process.pid}, which would free the slot too early)\n`);
          return;
        }
        stopped = tree;
        for (const { pid } of tree) try { process.kill(pid, sig); } catch {}
        setTimeout(() => {
          const left = stopped?.filter(alive).map(({ pid }) => pid).join(" ");
          if (left) process.stderr.write(`queue: the slot stays held, still running: ${left}. To force them: kill -9 ${left} (not ${process.pid}, which would free the slot too early)\n`);
        }, 1000);
      };
      child.on("error", (e) => { process.stderr.write(`queue: ${e.message}\n`); done(127); });
      child.on("close", async (code, sig) => {
        while ((stopped = stopped?.filter(alive))?.length) await sleep(200);
        done(code ?? signalCode(sig));
      });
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
