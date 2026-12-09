import assert from 'node:assert/strict';
import { test } from 'node:test';
import { firmware, night, scene, demonstration } from '../fixtures/firmware.js';
import { parseImage } from '../image/wasm.js';
import { operate } from '../bench/run.js';
import { normalizeScenario, STATUS, PORT } from '../bench/scenario.js';
import { inspectRun } from '../inspection/observations.js';
import { contrastReports } from '../inspection/contrast.js';
import { handover } from '../inspection/handover.js';

const execute = async (mode, input, opt) => {
  const image = parseImage(firmware(mode));
  const scenario = normalizeScenario(input);
  return inspectRun(image, scenario, await operate(image, scenario, opt));
};

test('真实固件的运行内存和槽位提供不同的复电证据', async () => {
  const [fixed, old] = await Promise.all([
    execute('retained', demonstration), execute('volatile', demonstration),
  ]);
  assert.notEqual(fixed.artifact.digest, old.artifact.digest);
  assert.equal(fixed.scenario.digest, old.scenario.digest);
  const firstFixed = fixed.records[0].observation;
  const firstOld = old.records[0].observation;
  assert.deepEqual(firstFixed.slots.after, [7, STATUS.night, 12, 0]);
  assert.deepEqual(firstOld.slots.after, [0, 0, 0, 0]);
  assert.equal(firstFixed.memory.delta.state, 'changed');
  assert.equal(firstFixed.memory.after.bytes, firstOld.memory.after.bytes);

  const reboot = fixed.records.find(row => row.tick === 5);
  assert.equal(reboot.observation.epoch, 1);
  assert.equal(reboot.observation.memory.before.bytes, '00'.repeat(16));
  assert.deepEqual(reboot.observation.slots.before, firstFixed.slots.after);
  assert.equal(reboot.attempted.status, STATUS.night);
  const badReboot = old.records.find(row => row.tick === 5);
  assert.equal(badReboot.attempted.status, STATUS.unknown);
  assert.equal(badReboot.observed.status, STATUS.night);
  const next = old.records.find(row => row.tick === 6);
  assert.equal(next.observed.status, STATUS.unknown);
  assert.deepEqual(contrastReports(fixed, old).summary.firstVisible, { tick: 6, state: 'regressed' });
});

test('合规输入分开保留电路拒绝、选择的不透明窗口和实际应答', async () => {
  const report = await execute('retained', demonstration);
  const rejected = report.records.find(row => row.tick === 7);
  assert.equal(rejected.focus, 'screen-rejected');
  assert.equal(rejected.attempted.status, STATUS.closed);
  assert.equal(rejected.observed.status, STATUS.night);
  assert.deepEqual(rejected.observation.acknowledgement, { kind: 'rejected', request: rejected.attempted.request });
  assert.equal(report.summary.firstUnsafe, 7);
  const restored = report.records.find(row => row.tick === 8);
  assert.equal(restored.focus, 'confirmed');
  assert.equal(restored.observed.status, STATUS.closed);
  const blackout = report.records.find(row => row.tick === 12);
  assert.equal(blackout.focus, 'confirmed');
  assert.equal(blackout.observation.memory.after, null);
  assert.equal(blackout.observation.memory.delta.state, 'not-observed');
  assert.deepEqual(blackout.notes.map(note => note.code), ['radio-offline', 'memory-not-observed']);
});

test('旧应答在新请求等待时仍能观察为旧显示，复电清空队列', async () => {
  const report = await execute('retained', scene('queue', [
    { tick: 1, bulletin: night(1), ack: 'none' },
    { tick: 2, manual: true, ack: 'previous' },
    { tick: 3, reboot: true, ack: 'previous' },
    { tick: 4, ack: 'current' },
  ]));
  const [one, two, three, four] = report.records;
  assert.equal(one.focus, 'waiting-screen');
  assert.deepEqual(two.observation.acknowledgement, { kind: 'applied', request: one.attempted.request });
  assert.equal(two.observed.status, STATUS.night);
  assert.equal(two.attempted.status, STATUS.closed);
  assert.equal(two.focus, 'waiting-screen');
  assert.deepEqual(three.observation.acknowledgement, { kind: 'empty' });
  assert.deepEqual(three.observation.pending, [three.attempted.request]);
  assert.equal(four.observation.acknowledgement.kind, 'applied');
  assert.equal(four.observed.status, STATUS.closed);
});

test('只读闪存仍能完成当前显示，之后的复电不保留被拒写的材料', async () => {
  const report = await execute('retained', scene('write-protect', [
    { tick: 1, bulletin: night(11), flash: 'readonly' },
    { tick: 2, reboot: true, radio: false },
  ]));
  const [before, after] = report.records;
  assert.equal(before.focus, 'confirmed');
  assert.equal(before.observed.revision, 11);
  assert.deepEqual(before.observation.slots.after, [0, 0, 0, 0]);
  assert.equal(before.notes.filter(note => note.code === 'flash-write-refused').length, 3);
  assert.equal(after.focus, 'wrong-request');
  assert.equal(after.observed.status, STATUS.unknown);
  assert.equal(after.expectation.reason, 'last-confirmed-offline');
});

test('活动、观察窗和运行异常分别终止后续帧，不伪造未完成观察', async () => {
  const input = scene('bad-firmware', [{ tick: 2 }, { tick: 4 }, { tick: 5 }]);
  const probes = [
    ['bad-mark', 'FIRMWARE_WINDOW'],
    ['trap', 'WASM_TRAP'],
    ['saturate', 'FIRMWARE_ACTIVITY'],
  ];
  for (const [mode, error] of probes) {
    const report = await execute(mode, input);
    assert.deepEqual(report.stopped, { tick: 2, error });
    assert.equal(report.records[0].focus, 'execution-fault');
    assert.equal(report.records[0].observation.acknowledgement.kind, 'unobserved');
    assert.equal(report.records[1].focus, 'unobserved');
    assert.equal(report.records[1].observed, null);
    assert.equal(report.records[2].unavailable.error, error);
  }
});

test('失速模块由隔离工位终止，并可以继续新一次独立运行', async () => {
  const input = scene('timeout', [{ tick: 1, bulletin: night(1) }, { tick: 2 }]);
  const stopped = await execute('loop', input, { stepMs: 150 });
  assert.deepEqual(stopped.stopped, { tick: 1, error: 'FIRMWARE_TIMEOUT' });
  assert.ok(stopped.records.every(row => row.observation === null));
  assert.equal(stopped.summary.counts.unobserved, 2);
  const next = await execute('retained', input);
  assert.equal(next.summary.counts.confirmed, 2);
  assert.equal(next.stopped, null);
});

test('交接时将过期仍显示可通行以及真正未观察的时期分开', async () => {
  const run = await execute('retained', demonstration);
  const shift = handover(run, { start: 6, end: 12 });
  assert.equal(shift.report, run.digest);
  const alert = shift.periods.find(period => period.state === 'stale-access-notice');
  assert.equal(alert.start, 7);
  assert.equal(alert.visible, 'night');
  assert.equal(alert.required, 'closed');
  assert.equal(alert.rejections, 1);
  assert.deepEqual(shift.tasks[0].evidenceBoundary, { tick: 8, evidence: 'matched-frame' });
  const warning = run.records.find(row => row.tick === 7);
  assert.equal(warning.observation.bus.find(entry => entry.type === 'read' && entry.port === PORT.manual).value, 1);
  assert.throws(() => handover(run, { start: 3, end: 2 }), { code: 'HANDOVER_RANGE' });
});
