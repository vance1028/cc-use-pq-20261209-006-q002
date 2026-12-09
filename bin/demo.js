import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFixtures } from '../fixtures/firmware.js';

const work = await mkdtemp(join(tmpdir(), 'snowline-evening-'));
try {
  await writeFixtures(work);
  const shelf = join(work, 'records');
  const base = join(work, 'retained.wasm');
  const trial = join(work, 'volatile.wasm');
  const scenario = join(work, 'evening.json');
  const call = (...args) => JSON.parse(execFileSync(process.execPath, ['bin/main.js', ...args], { encoding: 'utf8' }));
  const intake = (image) => call('run', '--image', image, '--scenario', scenario, '--shelf', shelf);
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
  assert.deepEqual(call('list', '--shelf', shelf).reports.sort(), [left.receipt.report, right.receipt.report].sort());
  process.stdout.write(JSON.stringify({
    images: [left.receipt.image, right.receipt.image],
    reports: [left.receipt.report, right.receipt.report],
    firstEvidence: comparison.summary.firstEvidence,
    firstVisible: comparison.summary.firstVisible,
    rejected: reject.selected.observation.acknowledgement.kind,
    memoryEvidence: [left.summary.observedMemory, right.summary.observedMemory],
    retainedRecoveredFromReboot: reboot.selected.observation.reboot,
    replayReceipt: checked.checked,
  }) + '\n');
} finally {
  await rm(work, { recursive: true, force: true });
}
