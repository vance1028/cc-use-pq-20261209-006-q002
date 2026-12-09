import assert from 'node:assert/strict';
import { test } from 'node:test';
import { firmware, night, scene } from '../fixtures/firmware.js';
import { parseImage } from '../image/wasm.js';
import { normalizeScenario, STATUS } from '../bench/scenario.js';
import { operate } from '../bench/run.js';
import { inspectRun } from '../inspection/observations.js';
import { handover } from '../inspection/handover.js';
import { viewTimeline } from '../inspection/timeline.js';

test('多故障相遇时对轮询、现场证据和下一班交接作出独立判断', async () => {
  const image = parseImage(firmware());
  const scenario = normalizeScenario(scene('end-of-shift', [
    { tick: 1, bulletin: night(9, 5) },
    { tick: 2, radio: false },
    { tick: 4, manual: true, ack: 'none' },
    { tick: 5, reboot: true, ack: 'rejected', observe: false },
    { tick: 6, ack: 'current' },
    { tick: 7, manual: false },
    { tick: 8, radio: true, bulletin: night(11, 20), flash: 'readonly' },
    { tick: 9, radio: false, reboot: true },
  ]));
  const report = inspectRun(image, scenario, await operate(image, scenario));
  assert.equal(report.summary.firstUnsafe, 4);
  const edge = report.records.find(row => row.tick === 5);
  assert.equal(edge.expectation.reason, 'manual-closure');
  assert.equal(edge.observed.status, STATUS.night);
  assert.equal(edge.observation.epoch, 1);
  assert.equal(edge.observation.acknowledgement.kind, 'rejected');
  assert.ok(edge.notes.some(note => note.code === 'memory-not-observed'));
  const closed = report.records.find(row => row.tick === 6);
  assert.equal(closed.observed.status, STATUS.closed);
  const ended = report.records.find(row => row.tick === 7);
  assert.equal(ended.expectation.reason, 'bulletin-expired');
  assert.equal(ended.observed.status, STATUS.unknown);
  const onlyFreshOutput = report.records.find(row => row.tick === 8);
  assert.equal(onlyFreshOutput.observed.revision, 11);
  assert.equal(onlyFreshOutput.observation.slots.after[0], 9);
  const afterCycle = report.records.find(row => row.tick === 9);
  assert.equal(afterCycle.observed.status, STATUS.unknown);
  assert.equal(afterCycle.expectation.revision, 11);
  const alerted = handover(report).tasks;
  assert.deepEqual(alerted[0].evidenceBoundary, { tick: 5, evidence: 'continuity-lost' });
  const pages = viewTimeline(report, { start: 4, limit: 2 });
  assert.deepEqual(pages.rows.map(row => row.tick), [4, 5]);
  assert.equal(pages.nextAfter, edge.index);
});
