import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { QueueTimeout, status, withSlot } from "../gate/queue.mjs";

// The gate runs this suite inside a queue slot, which sets the flag; these tests need it unset.
delete process.env.HARNESS_QUEUE_HELD;

const tmp = () => mkdtempSync(join(tmpdir(), "queue-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const quiet = { pollMs: 5, onWait() {} };
const CLI = new URL("../gate/queue.mjs", import.meta.url).pathname;

test("FIFO order with one slot", async () => {
  const stateDir = tmp();
  const order = [];
  const job = (id) => withSlot(async () => { order.push(`start${id}`); await sleep(30); order.push(`end${id}`); }, { ...quiet, stateDir, slots: 1 });
  const all = [];
  for (const id of [1, 2, 3]) { all.push(job(id)); await sleep(15); }
  await Promise.all(all);
  assert.deepEqual(order, ["start1", "end1", "start2", "end2", "start3", "end3"]);
});

test("two slots allow two at once, never three", async () => {
  const stateDir = tmp();
  let now = 0, peak = 0;
  const job = () => withSlot(async () => { peak = Math.max(peak, ++now); await sleep(40); now--; }, { ...quiet, stateDir, slots: 2 });
  const all = [];
  for (let i = 0; i < 4; i++) { all.push(job()); await sleep(5); }
  await Promise.all(all);
  assert.equal(peak, 2);
});

test("a dead holder frees its slot and a dead waiter is dropped", async () => {
  const stateDir = tmp();
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  const rec = JSON.stringify({ pid: dead, name: "ghost", dir: "/", at: 1 });
  mkdirSync(join(stateDir, "slots"), { recursive: true });
  mkdirSync(join(stateDir, "wait"), { recursive: true });
  writeFileSync(join(stateDir, "slots", "slot-0.json"), rec);
  writeFileSync(join(stateDir, "wait", "000000000000001-00000001-aaaaaa.json"), rec);
  let ran = false;
  await withSlot(async () => { ran = true; }, { ...quiet, stateDir, slots: 1, timeoutMs: 5000, onTimeout: "fail" });
  assert.ok(ran);
  assert.deepEqual(readdirSync(join(stateDir, "wait")), []);
  assert.deepEqual(readdirSync(join(stateDir, "slots")), []);
});

test("held env runs at once without a slot", async () => {
  const stateDir = tmp();
  process.env.HARNESS_QUEUE_HELD = "1";
  try {
    await withSlot(async () => {
      await withSlot(async () => {
        assert.equal(status({ stateDir, slots: 1 }).holders.length, 0);
      }, { ...quiet, stateDir, slots: 1 });
    }, { ...quiet, stateDir, slots: 1 });
  } finally {
    delete process.env.HARNESS_QUEUE_HELD;
  }
});

test("timeout: fail throws, run proceeds anyway", async () => {
  const stateDir = tmp();
  const hold = withSlot(() => sleep(400), { ...quiet, stateDir, slots: 1 });
  await sleep(30);
  await assert.rejects(withSlot(async () => {}, { ...quiet, stateDir, slots: 1, timeoutMs: 60, onTimeout: "fail" }), QueueTimeout);
  assert.equal(status({ stateDir, slots: 1 }).waiters.length, 0);
  let ran = false;
  await withSlot(async () => { ran = true; }, { ...quiet, stateDir, slots: 1, timeoutMs: 60 });
  assert.ok(ran);
  await hold;
});

test("CLI passes through exit code and sets the held env", () => {
  const env = { ...process.env, HARNESS_QUEUE_DIR: tmp(), HARNESS_QUEUE_SLOTS: "1" };
  delete env.HARNESS_QUEUE_HELD;
  const r = spawnSync(process.execPath, [CLI, "run", "--", process.execPath, "-e", "console.log(process.env.HARNESS_QUEUE_HELD); process.exit(7)"], { env, encoding: "utf8" });
  assert.equal(r.status, 7);
  assert.equal(r.stdout.trim(), "1");
  const s = spawnSync(process.execPath, [CLI, "status"], { env, encoding: "utf8" });
  assert.match(s.stdout, /idle/);
});

test("a live holder past the max hold time stops blocking the queue", async () => {
  const stateDir = tmp();
  mkdirSync(join(stateDir, "slots"), { recursive: true });
  writeFileSync(join(stateDir, "slots", "slot-0.json"), JSON.stringify({ pid: process.pid, name: "hung", dir: "/", at: Date.now() - 100 * 60_000 }));
  let ran = false;
  await withSlot(async () => { ran = true; }, { ...quiet, stateDir, slots: 1, timeoutMs: 500, onTimeout: "fail" });
  assert.ok(ran);
});
