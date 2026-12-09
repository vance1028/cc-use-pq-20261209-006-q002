import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFixtures } from '../fixtures/firmware.js';
import { STATUS } from '../bench/scenario.js';

const work = await mkdtemp(join(tmpdir(), 'snowline-evening-'));
try {
  await writeFixtures(work);
  const shelf = join(work, 'records');
  const base = join(work, 'retained.wasm');
  const trial = join(work, 'volatile.wasm');
  const scenario = join(work, 'evening.json');
  const weekendScenario = join(work, 'weekend.json');
  const call = (...args) => JSON.parse(execFileSync(process.execPath, ['bin/main.js', ...args], { encoding: 'utf8' }));
  const intake = (image, source = scenario) => call('run', '--image', image, '--scenario', source, '--shelf', shelf);
  const left = intake(base);
  const right = intake(trial);
  const comparison = call('compare', '--shelf', shelf, '--base', left.receipt.report, '--trial', right.receipt.report);
  assert.equal(comparison.summary.firstEvidence.channel, 'retention');
  assert.deepEqual(comparison.summary.firstVisible, { tick: 6, state: 'regressed' });
  const reboot = call('locate', '--shelf', shelf, '--report', right.receipt.report, '--tick', '5');
  assert.equal(reboot.selected.observation.epoch, 1);
  assert.ok(reboot.selected.notes.some(note => note.code === 'fresh-module-instance'));
  assert.equal(reboot.requestPath.evidence[0].outcome, 'superseded');
  const reject = call('locate', '--shelf', shelf, '--report', left.receipt.report, '--tick', '7');
  assert.equal(reject.selected.focus, 'screen-rejected');
  const receiptFile = join(work, 'receipt.json');
  await writeFile(receiptFile, JSON.stringify(left.receipt));
  const checked = call('verify', '--shelf', shelf, '--report', left.receipt.report, '--receipt', receiptFile,
    '--image', base, '--scenario', scenario);
  assert.equal(checked.checked, 'replay');
  assert.equal(intake(base).reused, true);

  // 周末夜滑工况：周五夜场跨自然日，第二班收到周六日场初版公告。
  const swing = intake(base, weekendScenario);
  const swingId = swing.receipt.report;
  const shift = call('handover', '--shelf', shelf, '--report', swingId);
  const friday = shift.sessions.find(item => item.id === 'friday-night');
  const saturday = shift.sessions.find(item => item.id === 'saturday-day');
  assert.deepEqual(friday.notices.map(item => item.disposition), ['accepted']);
  assert.deepEqual(saturday.notices.map(item => item.disposition), ['preview', 'accepted']);
  assert.deepEqual(shift.unscopedNotices, []);
  assert.equal(friday.lastServed.tick, 1500);
  assert.equal(friday.lastServed.status, STATUS.night);
  const closure = shift.periods.find(period => period.cause === 'manual-closure');
  assert.deepEqual(closure.serving, ['friday-night']);
  assert.deepEqual(closure.local.start, { day: 0, minute: 1380 });
  const preview = call('locate', '--shelf', shelf, '--report', swingId, '--tick', '1470');
  assert.equal(preview.selected.expectation.bulletin.disposition, 'preview');
  assert.ok(preview.selected.notes.some(note => note.code === 'next-session-preview'));
  assert.equal(preview.selected.observed.status, STATUS.closed);
  const restored = call('locate', '--shelf', shelf, '--report', swingId, '--tick', '1500');
  assert.equal(restored.selected.expectation.status, STATUS.night);
  assert.equal(restored.selected.expectation.session, 'friday-night');
  const activated = call('locate', '--shelf', shelf, '--report', swingId, '--tick', '1921');
  assert.equal(activated.selected.observation.acknowledgement.kind, 'applied');
  assert.equal(activated.selected.observed.status, STATUS.open);
  const onlySaturday = call('handover', '--shelf', shelf, '--report', swingId, '--session', 'saturday-day');
  assert.deepEqual(onlySaturday.sessions.map(item => item.id), ['saturday-day']);
  const weekendReceipt = join(work, 'weekend-receipt.json');
  await writeFile(weekendReceipt, JSON.stringify(swing.receipt));
  const checkedWeekend = call('verify', '--shelf', shelf, '--report', swingId, '--receipt', weekendReceipt,
    '--image', base, '--scenario', weekendScenario);
  assert.equal(checkedWeekend.checked, 'replay');

  assert.deepEqual(call('list', '--shelf', shelf).reports.sort(),
    [left.receipt.report, right.receipt.report, swingId].sort());
  process.stdout.write(JSON.stringify({
    images: [left.receipt.image, right.receipt.image],
    reports: [left.receipt.report, right.receipt.report],
    firstEvidence: comparison.summary.firstEvidence,
    firstVisible: comparison.summary.firstVisible,
    rejected: reject.selected.observation.acknowledgement.kind,
    memoryEvidence: [left.summary.observedMemory, right.summary.observedMemory],
    retainedRecoveredFromReboot: reboot.selected.observation.reboot,
    replayReceipt: checked.checked,
    weekend: {
      report: swingId,
      previewTick: preview.selected.tick,
      closureServed: closure.serving,
      switchTick: activated.selected.tick,
      unscopedNotices: shift.unscopedNotices.length,
      replayReceipt: checkedWeekend.checked,
    },
  }) + '\n');
} finally {
  await rm(work, { recursive: true, force: true });
}
