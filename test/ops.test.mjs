import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ALERT, ASK, CAP, CARD, LIVE, REAL_DATA, costFlags, parseOps } from '../ops.mjs';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const W = 'x: projects[0]';
const svc = (extra = {}) => ({ service: 's', plan: 'free', card: 'no', cap: 'hard', alert: 'yes', ...extra });
const flags = (extra) => costFlags({ ops: parseOps({ paidServices: [svc(extra)] }, W) });

describe('parseOps', () => {
  test('a missing block is null', () => {
    assert.equal(parseOps(undefined, W), null);
    assert.equal(parseOps(null, W), null);
  });
  test('an empty block normalizes to unknowns, never to guesses', () => {
    assert.deepEqual(parseOps({}, W), {
      dataKinds: [], countries: [], hostingRegion: null, paidServices: [],
      backup: { where: null, lastRestoreTest: null }, alerts: { errors: null, uptime: null, testAlertReceivedOn: null }, runbook: null, live: ASK, realData: ASK,
    });
  });
  test('a service with only a name is all ask-owner', () => {
    const [s] = parseOps({ paidServices: [{ service: 'vercel' }] }, W).paidServices;
    assert.deepEqual(s, { service: 'vercel', plan: ASK, card: ASK, cap: ASK, alert: ASK, alertTo: null, billingUrl: null });
  });
  test('bad shapes throw an error naming the project', () => {
    for (const bad of [
      'x', [], { paidServices: 'x' }, { paidServices: [1] }, { paidServices: [{}] },
      { paidServices: [{ service: 'a', card: 'maybe' }] }, { paidServices: [{ service: 'a', cap: 'soft' }] },
      { paidServices: [{ service: 'a', alert: true }] }, { paidServices: [{ service: 'a', plan: 5 }] },
      { live: 'sometimes' }, { realData: 'maybe' }, { realData: true }, { countries: 'US' }, { dataKinds: [1] }, { backup: 'nightly' }, { alerts: [] },
    ]) assert.throws(() => parseOps(bad, W), /x: projects\[0\]: /, JSON.stringify(bad));
  });
  test('a bad ops block fails loadRegistry with the project named', async () => {
    const { loadRegistry } = await import('../cos.mjs');
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'ops-'));
    const file = join(dir, 'projects.json');
    writeFileSync(file, JSON.stringify({ projects: [{ id: 'a', name: 'A', checkouts: [], ops: { live: 'x' } }] }));
    assert.throws(() => loadRegistry(file), /projects\[0\].*ops\.live/);
    writeFileSync(file, JSON.stringify({ projects: [{ id: 'a', name: 'A', checkouts: [] }] }));
    assert.equal(loadRegistry(file)[0].ops, null);
  });
});

describe('realData and testAlertReceivedOn', () => {
  test('realData accepts yes, no and ask-owner, and defaults to ask-owner', () => {
    assert.deepEqual(REAL_DATA, ['yes', 'no', ASK]);
    for (const v of REAL_DATA) assert.equal(parseOps({ realData: v }, W).realData, v);
    assert.equal(parseOps({}, W).realData, ASK);
  });
  test('testAlertReceivedOn is kept as written, or null', () => {
    assert.equal(parseOps({ alerts: { testAlertReceivedOn: ' 2026-12-02 ' } }, W).alerts.testAlertReceivedOn, '2026-12-02');
    assert.equal(parseOps({ alerts: { testAlertReceivedOn: 5 } }, W).alerts.testAlertReceivedOn, null);
  });
});

describe('costFlags', () => {
  test('no ops block, no services, and a clean free service give no flags', () => {
    assert.deepEqual(costFlags({ ops: null }), []);
    assert.deepEqual(costFlags({}), []);
    assert.deepEqual(flags(), []);
  });
  test('a service with nothing recorded is one short flag', () => {
    assert.deepEqual(flags({ plan: ASK, card: ASK, cap: ASK, alert: ASK }), ['s (nothing recorded)']);
  });
  test('an unrecorded plan is flagged as not recorded', () => {
    assert.deepEqual(flags({ plan: ASK }), ['s (plan not recorded)']);
  });
  test('a paid plan is flagged', () => {
    assert.deepEqual(flags({ plan: 'Pro' }), ['s (paid plan (Pro))']);
  });
  test('no cap and no alert recorded is flagged unless the service is free with no card, with ask-owner counting as not recorded', () => {
    assert.deepEqual(flags({ card: ASK, cap: 'none', alert: 'no' }), ['s (no cap or alert, card unknown)']);
    assert.deepEqual(flags({ plan: 'Pro', cap: 'none', alert: 'no' }), ['s (paid plan (Pro), no cap or alert)']);
    assert.deepEqual(flags({ plan: 'Pro', cap: ASK, alert: ASK }), ['s (paid plan (Pro), no cap or alert)']);
    assert.deepEqual(flags({ plan: 'Pro', cap: 'none', alert: ASK }), ['s (paid plan (Pro), no cap or alert)']);
    assert.deepEqual(flags({ plan: 'Pro', cap: ASK, alert: 'no' }), ['s (paid plan (Pro), no cap or alert)']);
    assert.deepEqual(flags({ plan: ASK, cap: 'none', alert: 'no' }), ['s (plan not recorded, no cap or alert)']);
  });
  test('a cap or an alert alone clears the no-cap-or-alert flag', () => {
    assert.deepEqual(flags({ cap: 'none', alert: 'yes' }), []);
    assert.deepEqual(flags({ cap: ASK, alert: 'yes' }), []);
    assert.deepEqual(flags({ cap: 'hard', alert: ASK }), []);
    assert.deepEqual(flags({ plan: 'Pro', cap: 'none', alert: 'yes' }), ['s (paid plan (Pro))']);
  });
  test('a free service with no card cannot bill, so no cap or alert is not flagged', () => {
    assert.deepEqual(flags({ plan: 'free', card: 'no', cap: 'none', alert: 'no' }), []);
    assert.deepEqual(flags({ plan: 'Free', card: 'no', cap: ASK, alert: ASK }), []);
    assert.deepEqual(flags({ plan: 'Hobby', card: 'no', cap: 'none', alert: 'no' }), []);
    assert.deepEqual(flags({ plan: 'free', card: 'yes', cap: 'none', alert: 'no' }), ['s (no cap or alert, card on file, cap not hard)']);
    assert.deepEqual(flags({ plan: 'free', card: ASK, cap: 'none', alert: 'no' }), ['s (no cap or alert, card unknown)']);
  });
  test('plan is compared case-insensitively and Hobby counts as free', () => {
    assert.deepEqual(flags({ plan: 'Free' }), []);
    assert.deepEqual(flags({ plan: 'HOBBY' }), []);
    assert.deepEqual(flags({ plan: 'hobby' }), []);
    assert.deepEqual(flags({ plan: 'Pro' }), ['s (paid plan (Pro))']);
  });
  test('cap alert-only with no alert is inconsistent', () => {
    assert.deepEqual(flags({ cap: 'alert-only', alert: 'no' }), ['s (cap alert-only but no alert)']);
    assert.deepEqual(flags({ cap: 'alert-only', alert: 'yes' }), []);
    assert.deepEqual(flags({ cap: 'alert-only', alert: ASK }), []);
  });
  test('a card on file needs a hard cap, and an unknown card is flagged', () => {
    assert.deepEqual(flags({ card: 'yes', cap: 'none' }), ['s (card on file, cap not hard)']);
    assert.deepEqual(flags({ card: 'yes', cap: 'alert-only' }), ['s (card on file, cap not hard)']);
    assert.deepEqual(flags({ card: 'yes', cap: ASK }), ['s (card on file, cap not hard)']);
    assert.deepEqual(flags({ card: 'yes', cap: 'hard' }), []);
    assert.deepEqual(flags({ card: ASK }), ['s (card unknown)']);
    assert.deepEqual(flags({ card: 'no', cap: 'none', alert: 'yes' }), []);
  });
  test('one string per flagged service', () => {
    const ops = parseOps({ paidServices: [svc({ service: 'a' }), svc({ service: 'b', plan: ASK }), svc({ service: 'c', plan: 'Pro' })] }, W);
    assert.deepEqual(costFlags({ ops }), ['b (plan not recorded)', 'c (paid plan (Pro))']);
  });
});

describe('the real projects.json', () => {
  const registry = JSON.parse(readFileSync(join(ROOT, 'projects.json'), 'utf8'));
  test('every active project has an ops block that parses', () => {
    for (const p of registry.projects) {
      assert.ok(p.ops, `${p.id} has no ops block`);
      assert.doesNotThrow(() => parseOps(p.ops, p.id), p.id);
    }
  });
  test('every value is in its allowed set, spelled out in the file', () => {
    for (const p of registry.projects) {
      assert.ok(LIVE.includes(p.ops.live), `${p.id} live`);
      for (const s of p.ops.paidServices) {
        const at = `${p.id}/${s.service}`;
        assert.ok(s.plan && typeof s.plan === 'string', `${at} plan`);
        assert.ok(CARD.includes(s.card), `${at} card`);
        assert.ok(CAP.includes(s.cap), `${at} cap`);
        assert.ok(ALERT.includes(s.alert), `${at} alert`);
      }
    }
  });
  test('every service a project lists in secrets is in its paidServices', () => {
    for (const p of registry.projects) {
      const named = new Set((p.secrets ?? []).map((s) => s.where.split(':')[0]).filter((w) => w !== 'local'));
      const listed = new Set(p.ops.paidServices.map((s) => s.service));
      for (const w of named) assert.ok(listed.has(w), `${p.id} uses ${w} but ops does not list it`);
    }
  });
});
