import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { demonstration, firmware, night, scene, weekend, writeFixtures } from '../fixtures/firmware.js';
import { parseImage } from '../image/wasm.js';
import { normalizeScenario, STATUS } from '../bench/scenario.js';
import { operate } from '../bench/run.js';
import { expectations } from '../inspection/expectation.js';
import { inspectRun } from '../inspection/observations.js';
import { handover } from '../inspection/handover.js';
import { contrastReports } from '../inspection/contrast.js';
import { runCli } from '../bin/main.js';

const withSessions = sessions => ({
  schema: 2, station: 'training-slope', name: 'x', sessions, frames: [{ tick: 1 }],
});

const shared = {
  schema: 2,
  station: 'training-slope',
  name: 'shared-screen',
  sessions: [
    { id: 'morning', opens: { day: 0, minute: 480 }, closes: { day: 0, minute: 720 } },
    { id: 'overlap', opens: { day: 0, minute: 600 }, closes: { day: 0, minute: 840 } },
  ],
  frames: [
    { tick: 500, bulletin: { revision: 1, status: 'open', expires: 700 } },
    { tick: 650, bulletin: { revision: 2, status: 'closed', expires: 800 } },
    { tick: 660, bulletin: { session: 'overlap', revision: 5, status: 'night', expires: 900 } },
    { tick: 750 },
  ],
};

const ended = {
  schema: 2,
  station: 'training-slope',
  name: 'ended-session',
  sessions: [{ id: 'morning', opens: { day: 0, minute: 480 }, closes: { day: 0, minute: 720 } }],
  frames: [
    { tick: 500, bulletin: { session: 'morning', revision: 1, status: 'open', expires: 700 } },
    { tick: 800, bulletin: { session: 'morning', revision: 2, status: 'closed', expires: 900 } },
    { tick: 850, bulletin: { revision: 3, status: 'open', expires: 900 } },
  ],
};

const run = async (body, mode = 'retained') => {
  const image = parseImage(firmware(mode));
  const scenario = normalizeScenario(body);
  return inspectRun(image, scenario, await operate(image, scenario));
};

test('场次边界归一化为本地分钟且场景身份与声明次序无关', () => {
  const first = normalizeScenario(weekend);
  const second = normalizeScenario({ ...weekend, sessions: [...weekend.sessions].reverse() });
  assert.equal(first.digest, second.digest);
  assert.equal(first.schema, 2);
  assert.deepEqual(first.sessions, [
    { id: 'friday-night', opens: 1080, closes: 1560 },
    { id: 'saturday-day', opens: 1920, closes: 2460 },
  ]);
  assert.equal(first.frames[2].bulletin.session, 'saturday-day');
  const reordered = normalizeScenario({
    frames: weekend.frames, sessions: weekend.sessions, slots: [0, 0, 0, 0],
    station: 'training-slope', name: 'friday-night-weekend', schema: 2,
  });
  assert.equal(reordered.digest, first.digest);
});

test('场次与归属声明在导入时严格校验并具备定位', () => {
  const bad = [
    [withSessions([{ id: 'a', opens: { day: 0, minute: 1 }, closes: { day: 0, minute: 1 } }]), 'SCENARIO_SESSION'],
    [withSessions([{ id: 'a', opens: { day: 0, minute: 1 }, closes: { day: 0, minute: 1440 } }]), 'SCENARIO_SESSION'],
    [withSessions([{ id: 'a', opens: { day: 7, minute: 0 }, closes: { day: 7, minute: 1 } }]), 'SCENARIO_SESSION'],
    [withSessions([{ id: 'a!', opens: { day: 0, minute: 0 }, closes: { day: 0, minute: 1 } }]), 'SCENARIO_SESSION'],
    [withSessions([
      { id: 'a', opens: { day: 0, minute: 0 }, closes: { day: 0, minute: 1 } },
      { id: 'a', opens: { day: 0, minute: 2 }, closes: { day: 0, minute: 3 } },
    ]), 'SCENARIO_SESSION'],
    [withSessions([{ id: 'a', opens: { day: 0, minute: 0 }, closes: { day: 0, minute: 1 }, extra: 1 }]), 'SCENARIO_FIELD'],
    [withSessions([{ id: 'a', opens: { day: 0, minute: 0, hour: 0 }, closes: { day: 0, minute: 1 } }]), 'SCENARIO_FIELD'],
    [{ schema: 2, station: 'training-slope', name: 'x', frames: [{ tick: 1 }] }, 'SCENARIO_SESSION'],
    [{ schema: 1, station: 'training-slope', name: 'x', sessions: [], frames: [{ tick: 1 }] }, 'SCENARIO_FIELD'],
    [{ schema: 3, station: 'training-slope', name: 'x', frames: [{ tick: 1 }] }, 'SCENARIO_VERSION'],
  ];
  for (const [input, code] of bad) {
    assert.throws(() => normalizeScenario(input), { code });
  }
  assert.throws(() => normalizeScenario(withSessions(
    Array.from({ length: 13 }, (_, i) => ({ id: 's' + i, opens: { day: 0, minute: i * 2 }, closes: { day: 0, minute: i * 2 + 1 } })),
  )), { code: 'SCENARIO_SESSION' });
  assert.throws(() => normalizeScenario({
    schema: 2, station: 'training-slope', name: 'x',
    sessions: [{ id: 'a', opens: { day: 0, minute: 0 }, closes: { day: 0, minute: 10 } }],
    frames: [{ tick: 1, bulletin: { revision: 1, status: 'open', expires: 5, session: 'b' } }],
  }), { code: 'SCENARIO_BULLETIN', at: 'frames[0].bulletin' });
  assert.throws(
    () => normalizeScenario(scene('tagged', [{ tick: 1, bulletin: { ...night(3), session: 'x' } }])),
    { code: 'SCENARIO_FIELD', at: 'frames[0].bulletin.session' },
  );
});

test('夜场跨自然日，周六预告不提前解除闭场也不提前开放', () => {
  const rules = expectations(normalizeScenario(weekend));
  assert.deepEqual(rules.map(rule => [
    rule.status, rule.revision, rule.reason, rule.session, rule.bulletin.disposition,
  ]), [
    [STATUS.night, 7, 'confirmed-bulletin', 'friday-night', 'accepted'],
    [STATUS.closed, 0, 'manual-closure', 'friday-night', 'idle'],
    [STATUS.closed, 0, 'manual-closure', 'friday-night', 'preview'],
    [STATUS.night, 7, 'confirmed-bulletin', 'friday-night', 'idle'],
    [STATUS.closed, 0, 'no-serving-session', null, 'idle'],
    [STATUS.open, 1, 'confirmed-bulletin', 'saturday-day', 'idle'],
    [STATUS.open, 8, 'confirmed-bulletin', 'saturday-day', 'accepted'],
    [STATUS.open, 8, 'confirmed-bulletin', 'saturday-day', 'idle'],
  ]);
  const preview = rules[2];
  assert.equal(preview.bulletin.session, 'saturday-day');
  assert.equal(preview.bulletin.lane, 'saturday-day');
  assert.deepEqual(preview.serving, ['friday-night']);
});

test('多场共用屏时无归属通知保留无法确定适用范围的证据', () => {
  const [inferred, ambiguous, declared, settled] = expectations(normalizeScenario(shared));
  assert.equal(inferred.bulletin.disposition, 'accepted');
  assert.equal(inferred.bulletin.lane, 'morning');
  assert.equal(inferred.bulletin.session, null);
  assert.equal(inferred.session, 'morning');
  assert.equal(ambiguous.bulletin.disposition, 'ambiguous-scope');
  assert.deepEqual(ambiguous.bulletin.candidates, ['morning', 'overlap']);
  assert.equal(ambiguous.bulletin.lane, null);
  assert.equal(ambiguous.reason, 'shared-session-scope');
  assert.equal(ambiguous.status, STATUS.unknown);
  assert.deepEqual(ambiguous.contenders.map(item => [item.session, item.status, item.revision]), [
    ['morning', STATUS.open, 1], ['overlap', STATUS.unknown, 0],
  ]);
  assert.equal(declared.bulletin.disposition, 'accepted');
  assert.equal(declared.bulletin.lane, 'overlap');
  assert.equal(declared.reason, 'shared-session-scope');
  assert.equal(settled.session, 'overlap');
  assert.equal(settled.status, STATUS.night);
  assert.equal(settled.revision, 5);
});

test('共用场次要求一致时范围确定，手动闭场覆盖全部在场场次', () => {
  const agreed = {
    schema: 2,
    station: 'training-slope',
    name: 'agreed-scope',
    sessions: [
      { id: 'first', opens: { day: 0, minute: 100 }, closes: { day: 0, minute: 200 } },
      { id: 'second', opens: { day: 0, minute: 150 }, closes: { day: 0, minute: 300 } },
    ],
    frames: [{ tick: 160 }, { tick: 170, manual: true }],
  };
  const [calm, manual] = expectations(normalizeScenario(agreed));
  assert.equal(calm.reason, 'no-confirmed-bulletin');
  assert.deepEqual(calm.serving, ['first', 'second']);
  assert.equal(calm.session, null);
  assert.equal(manual.reason, 'manual-closure');
  assert.equal(manual.status, STATUS.closed);
  assert.deepEqual(manual.serving, ['first', 'second']);
});

test('已结束场次与无场次时段的通知各有可查询证据', () => {
  const [, late, orphan] = expectations(normalizeScenario(ended));
  assert.equal(late.bulletin.disposition, 'session-ended');
  assert.equal(late.bulletin.lane, 'morning');
  assert.equal(late.reason, 'no-serving-session');
  assert.equal(orphan.bulletin.disposition, 'no-serving-session');
  assert.equal(orphan.bulletin.lane, null);
  assert.equal(orphan.reason, 'no-serving-session');
});

test('真实固件执行周末场次，预告与有应答的切换分别留证', async () => {
  const report = await run(weekend);
  assert.equal(report.scenario.sessions.length, 2);
  const at = tick => report.records.find(row => row.tick === tick);
  assert.equal(at(1470).observation.delivered, true);
  assert.equal(at(1470).expectation.bulletin.disposition, 'preview');
  assert.ok(at(1470).notes.some(note => note.code === 'next-session-preview' && note.session === 'saturday-day'));
  assert.equal(at(1470).observed.status, STATUS.closed);
  assert.equal(at(1500).observed.status, STATUS.night);
  assert.equal(at(1500).expectation.session, 'friday-night');
  assert.equal(at(1560).expectation.reason, 'no-serving-session');
  assert.equal(at(1920).focus, 'wrong-request');
  assert.equal(at(1921).observation.acknowledgement.kind, 'applied');
  assert.equal(at(1921).observed.status, STATUS.open);
  assert.equal(at(1921).focus, 'confirmed');
  assert.equal(report.summary.firstUnsafe, null);
  assert.deepEqual(report.records.map(row => row.expectation.serving.length), [1, 1, 1, 1, 0, 1, 1, 1]);
});

test('高版号预告被固件接受后造成正在服务场次提前开放可被定位', async () => {
  const early = {
    ...weekend,
    name: 'weekend-early-open',
    frames: weekend.frames.map(frame =>
      frame.tick === 1470 ? { ...frame, bulletin: { ...frame.bulletin, revision: 10 } } : frame),
  };
  const report = await run(early);
  const at = tick => report.records.find(row => row.tick === tick);
  assert.equal(at(1470).expectation.bulletin.disposition, 'preview');
  assert.equal(at(1470).observed.status, STATUS.closed);
  assert.equal(at(1500).observed.status, STATUS.open);
  assert.equal(at(1500).expectation.status, STATUS.night);
  assert.equal(at(1500).expectation.session, 'friday-night');
  assert.equal(report.summary.firstUnsafe, 1560);
  const shift = handover(report);
  const wrong = shift.periods.find(period => period.start === 1500);
  assert.equal(wrong.state, 'other-disagreement');
  assert.deepEqual(wrong.serving, ['friday-night']);
  assert.equal(wrong.visible, 'open');
  assert.equal(wrong.required, 'night');
  const stale = shift.periods.find(period => period.state === 'stale-access-notice');
  assert.equal(stale.start, 1560);
  assert.deepEqual(stale.serving, []);
});

test('跨复电的对比仍标明当前告示服务的场次', async () => {
  const rebooted = {
    ...weekend,
    name: 'weekend-reboot',
    frames: [weekend.frames[0], { tick: 1500 }, { tick: 1505, reboot: true }, { tick: 1510 }],
  };
  const [retained, volatile] = await Promise.all([run(rebooted, 'retained'), run(rebooted, 'volatile')]);
  const output = contrastReports(retained, volatile);
  assert.deepEqual(output.summary.firstVisible, { tick: 1505, state: 'regressed' });
  const change = output.changes.find(row => row.tick === 1505);
  assert.equal(change.expected.session, 'friday-night');
  assert.deepEqual(change.expected.serving, ['friday-night']);
  assert.equal(change.baseline.screen.status, STATUS.night);
  assert.equal(change.candidate.screen.status, STATUS.unknown);
});

test('交接按场次给出通知、最后复核要求和本地时间边界', async () => {
  const report = await run(weekend);
  const shift = handover(report);
  const friday = shift.sessions.find(item => item.id === 'friday-night');
  const saturday = shift.sessions.find(item => item.id === 'saturday-day');
  assert.deepEqual(friday.window, {
    opens: 1080, closes: 1560,
    opensLocal: { day: 0, minute: 1080 }, closesLocal: { day: 1, minute: 120 },
  });
  assert.deepEqual(friday.notices.map(item => [item.revision, item.disposition, item.scope]), [[7, 'accepted', 'declared']]);
  assert.deepEqual(saturday.notices.map(item => [item.revision, item.disposition, item.scope]), [
    [1, 'preview', 'declared'], [8, 'accepted', 'declared'],
  ]);
  assert.equal(friday.lastServed.tick, 1500);
  assert.deepEqual(friday.lastServed.local, { day: 1, minute: 60 });
  assert.equal(friday.lastServed.status, STATUS.night);
  assert.equal(saturday.lastServed.revision, 8);
  assert.deepEqual(shift.unscopedNotices, []);
  const closure = shift.periods.find(period => period.cause === 'manual-closure');
  assert.deepEqual(closure.serving, ['friday-night']);
  assert.deepEqual(closure.local.start, { day: 0, minute: 1380 });
  const filtered = handover(report, { session: 'saturday-day' });
  assert.deepEqual(filtered.sessions.map(item => item.id), ['saturday-day']);
  assert.ok(filtered.periods.length > 0 && filtered.periods.every(period => period.serving.includes('saturday-day')));
  assert.throws(() => handover(report, { session: 'monday-day' }), { code: 'HANDOVER_SESSION' });
});

test('共用屏的无归属通知在交接中列出候选场次', async () => {
  const report = await run(shared);
  const record = report.records.find(row => row.tick === 650);
  assert.ok(record.notes.some(note => note.code === 'scope-undetermined'));
  const shift = handover(report);
  assert.equal(shift.unscopedNotices.length, 1);
  const entry = shift.unscopedNotices[0];
  assert.equal(entry.tick, 650);
  assert.equal(entry.disposition, 'ambiguous-scope');
  assert.deepEqual(entry.serving, ['morning', 'overlap']);
  const morning = shift.sessions.find(item => item.id === 'morning');
  const overlap = shift.sessions.find(item => item.id === 'overlap');
  assert.deepEqual(morning.notices.map(item => item.scope), ['inferred', 'ambiguous']);
  assert.deepEqual(overlap.notices.map(item => item.scope), ['ambiguous', 'declared']);
  assert.equal(handover(report, { session: 'morning' }).unscopedNotices.length, 1);
  assert.equal(handover(report, { session: 'overlap' }).unscopedNotices.length, 1);
});

test('单时钟场景的报告与交接不携带场次字段', async () => {
  const report = await run(demonstration);
  assert.equal(report.scenario.sessions, undefined);
  assert.ok(report.records.every(row => !('serving' in row.expectation) && !('session' in row.expectation)));
  const shift = handover(report);
  assert.equal(shift.sessions, undefined);
  assert.equal(shift.unscopedNotices, undefined);
  assert.ok(shift.periods.every(period => period.serving === null && period.session === null && !('local' in period)));
  assert.throws(() => handover(report, { session: 'friday-night' }), { code: 'HANDOVER_SESSION' });
});

test('命令入口支持场次交接过滤、无归属清单与周末报告复验', async t => {
  const root = await mkdtemp(join(tmpdir(), 'snowline-weekend-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFixtures(root);
  const store = join(root, 'store');
  const image = join(root, 'retained.wasm');
  const scenario = join(root, 'weekend.json');
  const base = await runCli(['run', '--shelf', store, '--image', image, '--scenario', scenario]);
  const id = base.receipt.report;
  const shift = await runCli(['handover', '--shelf', store, '--report', id, '--session', 'saturday-day']);
  assert.deepEqual(shift.sessions.map(item => item.id), ['saturday-day']);
  assert.ok(shift.periods.every(period => period.serving.includes('saturday-day')));
  assert.deepEqual(shift.unscopedNotices, []);
  const full = await runCli(['handover', '--shelf', store, '--report', id]);
  assert.equal(full.sessions.length, 2);
  const receiptFile = join(root, 'receipt.json');
  await writeFile(receiptFile, JSON.stringify(base.receipt));
  const checked = await runCli(['verify', '--shelf', store, '--report', id, '--receipt', receiptFile,
    '--image', image, '--scenario', scenario]);
  assert.equal(checked.checked, 'replay');
  await assert.rejects(runCli(['handover', '--shelf', store, '--report', id, '--session', 'monday-day']),
    { code: 'HANDOVER_SESSION' });
});
