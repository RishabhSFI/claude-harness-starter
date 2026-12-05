import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadRegistry } from '../cos.mjs';
import { ASK, parseOps } from '../ops.mjs';
import { RUNBOOK_HEADINGS, blocksGoLive, findProject, goLiveBlockMessage, goLiveVerdict, missingHeadings, projectForFolder, readyLines, readyOk, renderReady } from '../ready.mjs';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const TEMPLATE = readFileSync(join(ROOT, 'templates', 'runbook.md'), 'utf8');
const W = 'x: projects[0]';

const full = {
  backup: { where: 'nightly dump on this Mac', lastRestoreTest: '2026-12-01' },
  alerts: { errors: 'Telegram bot', uptime: 'UptimeRobot check, alerts to the same bot', testAlertReceivedOn: '2026-12-02' },
  runbook: 'docs/runbook.md',
  live: 'no',
  realData: 'yes',
};
const project = (ops = full, id = 'demo') => ({ id, name: 'Demo', checkouts: ['/work/demo', '/work/demo-hosted'], aliases: ['demo app'], ops: parseOps(ops, W) });
const fsWith = (files) => ({ exists: (p) => p in files, read: (p) => files[p] });
const GOOD_FS = fsWith({ '/work/demo-hosted/docs/runbook.md': TEMPLATE });
const by = (lines, n) => lines.find((l) => l.name.startsWith(n));

describe('readyLines', () => {
  test('a fully recorded project passes all four lines, with evidence', () => {
    const lines = readyLines(project(), GOOD_FS);
    assert.equal(lines.length, 4);
    assert.ok(readyOk(lines), JSON.stringify(lines));
    assert.match(by(lines, '1').note, /last restore test 2026-12-01/);
    assert.match(by(lines, '2').note, /Telegram bot.*2026-12-02/);
    assert.match(by(lines, '4').note, /demo-hosted\/docs\/runbook\.md/);
  });
  test('an empty ops block fails every line', () => {
    const lines = readyLines(project({}), GOOD_FS);
    assert.deepEqual(lines.map((l) => l.status), ['FAIL', 'FAIL', 'FAIL', 'FAIL']);
  });
  test('no ops block at all fails', () => {
    assert.equal(readyOk(readyLines({ id: 'x', checkouts: [], ops: null })), false);
  });
  test('a backup never restored in a drill does not pass', () => {
    const l = by(readyLines(project({ ...full, backup: { where: 'dump' } }), GOOD_FS), '1');
    assert.equal(l.status, 'FAIL');
    assert.match(l.note, /never restored in a drill does not pass/);
  });
  test('a restore test that is not a date fails', () => {
    assert.equal(by(readyLines(project({ ...full, backup: { where: 'd', lastRestoreTest: 'yes' } }), GOOD_FS), '1').status, 'FAIL');
    assert.equal(by(readyLines(project({ ...full, backup: { where: 'd', lastRestoreTest: '2026-13-45' } }), GOOD_FS), '1').status, 'FAIL');
  });
  test('errors recorded but no received test alert fails; none recorded fails', () => {
    const noTest = by(readyLines(project({ ...full, alerts: { ...full.alerts, testAlertReceivedOn: null } }), GOOD_FS), '2');
    assert.equal(noTest.status, 'FAIL');
    assert.match(noTest.note, /testAlertReceivedOn/);
    assert.equal(by(readyLines(project({ ...full, alerts: { uptime: 'x', testAlertReceivedOn: '2026-12-02' } }), GOOD_FS), '2').status, 'FAIL');
    assert.equal(by(readyLines(project({ ...full, alerts: { ...full.alerts, testAlertReceivedOn: 'yes' } }), GOOD_FS), '2').status, 'FAIL');
  });
  test('uptime needs a recorded check', () => {
    assert.equal(by(readyLines(project({ ...full, alerts: { ...full.alerts, uptime: null } }), GOOD_FS), '3').status, 'FAIL');
  });
  test('runbook: missing path, missing file, missing headings, absolute path', () => {
    assert.match(by(readyLines(project({ ...full, runbook: null }), GOOD_FS), '4').note, /templates\/runbook\.md/);
    assert.match(by(readyLines(project(), fsWith({})), '4').note, /not found in any checkout/);
    const thin = by(readyLines(project(), fsWith({ '/work/demo/docs/runbook.md': '# Runbook\n\n## Who to tell\n' })), '4');
    assert.equal(thin.status, 'FAIL');
    assert.match(thin.note, /take the site down safely, restore, roll back, rotate a key/);
    const abs = project({ ...full, runbook: '/work/demo/docs/abs.md' });
    assert.equal(by(readyLines(abs, fsWith({ '/work/demo/docs/abs.md': TEMPLATE })), '4').status, 'PASS');
  });
  test('a runbook outside every checkout fails, by absolute path or ..', () => {
    const out = by(readyLines(project({ ...full, runbook: '/elsewhere/rb.md' }), fsWith({ '/elsewhere/rb.md': TEMPLATE })), '4');
    assert.equal(out.status, 'FAIL');
    assert.match(out.note, /outside this project's checkouts/);
    const up = by(readyLines(project({ ...full, runbook: '../secret/rb.md' }), fsWith({ '/work/secret/rb.md': TEMPLATE })), '4');
    assert.match(up.note, /outside this project's checkouts/);
  });
  test('a symlink pointing outside the checkout fails', () => {
    const fs = { ...fsWith({ '/work/demo/docs/runbook.md': TEMPLATE }), real: (p) => (p === '/work/demo/docs/runbook.md' ? '/elsewhere/rb.md' : p) };
    assert.match(by(readyLines(project(), fs), '4').note, /outside/);
  });
  test('dates must be real calendar dates, written YYYY-MM-DD, not in the future', () => {
    for (const bad of ['2026-02-30', '2026-13-01', '2026-2-3', '2999-01-01', '2026-12-01T00:00', 'yesterday']) {
      assert.equal(by(readyLines(project({ ...full, backup: { ...full.backup, lastRestoreTest: bad } }), GOOD_FS), '1').status, 'FAIL', bad);
    }
    assert.equal(by(readyLines(project({ ...full, backup: { ...full.backup, lastRestoreTest: '2026-02-28' } }), GOOD_FS), '1').status, 'PASS');
  });
  test('projectForFolder ignores case on macOS', { skip: process.platform !== 'darwin' }, () => {
    assert.equal(projectForFolder([project()], '/WORK/Demo/app').id, 'demo');
  });
  test('headings in plain text, not heading lines, do not count', () => {
    assert.equal(missingHeadings('who to tell\ntake the site down\nrestore\nroll back\nrotate a key').length, 5);
  });
  test('an unreadable runbook fails instead of throwing', () => {
    const fs = { exists: () => true, read: () => { throw Object.assign(new Error('x'), { code: 'EACCES' }); } };
    assert.match(by(readyLines(project(), fs), '4').note, /EACCES/);
  });
});

describe('runbook template', () => {
  test('has every heading the check requires, and passes the check as shipped', () => {
    assert.deepEqual(missingHeadings(TEMPLATE), []);
    assert.equal(RUNBOOK_HEADINGS.length, 5);
  });
});

describe('render and lookup', () => {
  test('a not-live real-data project says the wall blocks; others say report only', () => {
    const blocked = renderReady(project(), readyLines(project(), GOOD_FS));
    assert.match(blocked.split('\n')[0], /^ready demo: PASS \(the go-live wall blocks until this passes/);
    for (const ops of [{ ...full, live: 'yes' }, { ...full, live: ASK }, { ...full, realData: 'no' }, { ...full, realData: ASK }]) {
      assert.match(renderReady(project(ops), readyLines(project(ops), GOOD_FS)).split('\n')[0], /report only/);
    }
  });
  test('blocksGoLive is true only for realData yes and live no', () => {
    assert.equal(blocksGoLive(project()), true);
    assert.equal(blocksGoLive(project({ ...full, live: 'yes' })), false);
    assert.equal(blocksGoLive(project({ ...full, live: ASK })), false);
    assert.equal(blocksGoLive(project({ ...full, realData: ASK })), false);
    assert.equal(blocksGoLive(null), false);
  });
  test('findProject by id, alias, ambiguity and miss', () => {
    const list = [project(full, 'demo'), { ...project(full, 'other'), aliases: ['demo app'] }];
    assert.equal(findProject(list, 'DEMO').project.id, 'demo');
    assert.match(findProject(list, 'demo app').error, /more than one/);
    assert.match(findProject(list, 'nope').error, /no project/);
    assert.match(findProject(list, '').error, /usage/);
  });
  test('projectForFolder maps a folder inside any checkout, not a sibling with the same prefix', () => {
    const list = [project()];
    assert.equal(projectForFolder(list, '/work/demo').id, 'demo');
    assert.equal(projectForFolder(list, '/work/demo/app/sub').id, 'demo');
    assert.equal(projectForFolder(list, '/work/demo-hosted').id, 'demo');
    assert.equal(projectForFolder(list, '/work/demo2'), null);
    assert.equal(projectForFolder(list, null), null);
  });
});

describe('goLiveVerdict', () => {
  test('not live + real data: asks ready; live, unknown or unmapped: no rule', () => {
    assert.equal(goLiveVerdict([project()], '/work/demo', GOOD_FS).ok, true);
    assert.equal(goLiveVerdict([project()], '/work/demo', fsWith({})).ok, false);
    assert.equal(goLiveVerdict([project({ ...full, live: 'yes' })], '/work/demo', fsWith({})), null);
    assert.equal(goLiveVerdict([project({ ...full, live: ASK })], '/work/demo', fsWith({})), null);
    assert.equal(goLiveVerdict([project({ ...full, realData: ASK })], '/work/demo', fsWith({})), null);
    assert.equal(goLiveVerdict([project()], '/somewhere/else', fsWith({})), null);
  });
  test('the block message lists each failing line and says what to do', () => {
    const msg = goLiveBlockMessage(goLiveVerdict([project({ ...full, backup: {} })], '/work/demo', GOOD_FS), '`vercel deploy --prod`');
    assert.match(msg, /1 backup: no backup recorded/);
    assert.match(msg, /Telegram alerts: owner steps/);
    assert.match(msg, /cos\.mjs ready demo/);
  });
});

describe('cos.mjs ready', () => {
  const run = (...a) => spawnSync(process.execPath, [join(ROOT, 'cos.mjs'), 'ready', ...a, '--registry', join(ROOT, 'test', 'fixtures', 'go-live-registry.json')], { encoding: 'utf8' });
  test('a not-live real-data project prints four FAIL lines and exits 1', () => {
    const r = run('lumen-ops');
    assert.equal(r.status, 1);
    assert.equal((r.stdout.match(/: FAIL - /g) ?? []).length, 4);
  });
  test('a live project says report only in its header', () => {
    assert.match(run('harbor-fleet').stdout.split('\n')[0], /report only/);
  });
  test('an unknown project exits 2', () => {
    assert.equal(run('nope-nothing').status, 2);
  });
});
