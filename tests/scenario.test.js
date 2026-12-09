import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scene, night } from '../fixtures/firmware.js';
import { loadScenario, normalizeScenario, STATUS, MAX_STEPS, MAX_REVISION } from '../bench/scenario.js';
import { ShiftPolicy, expectations } from '../inspection/expectation.js';

test('实际场景身份与 JSON 排列无关并包含有效默认值', () => {
  const first = normalizeScenario(scene('same', [{ tick: 1, bulletin: night(7) }]));
  const second = normalizeScenario({
    name: 'same', station: 'training-slope', schema: 1, slots: [0, 0, 0, 0],
    frames: [{
      observe: true, ack: 'current', flash: 'writable', bulletin: { expires: 20, status: 'night', revision: 7 }, tick: 1,
    }],
  });
  assert.equal(first.digest, second.digest);
  assert.deepEqual(first.frames[0], {
    tick: 1, bulletin: { revision: 7, status: STATUS.night, expires: 20 },
    ack: 'current', flash: 'writable', observe: true,
  });
  const different = normalizeScenario(scene('same', [{ tick: 1, bulletin: night(7), observe: false }]));
  assert.notEqual(first.digest, different.digest);
});

test('输入无效必须在运行前拒绝且具备定位', () => {
  const scenarios = [
    [scene('out-of-order', [{ tick: 2 }, { tick: 1 }]), 'SCENARIO_TIME', 'frames[1]'],
    [scene('equal', [{ tick: 2 }, { tick: 2 }]), 'SCENARIO_TIME', 'frames[1]'],
    [scene('outside', [{ tick: MAX_REVISION + 1 }]), 'SCENARIO_TIME', 'frames[0]'],
    [scene('unknown-key', [{ tick: 0, program: true }]), 'SCENARIO_FIELD', 'frames[0].program'],
    [scene('field-type', [{ tick: 0, observe: 'yes' }]), 'SCENARIO_FIELD', 'frames[0]'],
    [scene('flash-type', [{ tick: 0, flash: 'failed' }]), 'SCENARIO_FLASH', 'frames[0]'],
    [scene('bad-ack', [{ tick: 0, ack: 'advance' }]), 'SCENARIO_ACK', 'frames[0]'],
    [scene('bad-revision', [{ tick: 0, bulletin: night(0) }]), 'SCENARIO_BULLETIN', 'frames[0].bulletin'],
    [scene('missing-expiry', [{ tick: 0, bulletin: { revision: 7, status: 'night' } }]), 'SCENARIO_BULLETIN', 'frames[0].bulletin'],
  ];
  for (const [scenario, code, at] of scenarios) {
    assert.throws(() => normalizeScenario(scenario), { code, at });
  }
  assert.throws(() => normalizeScenario(scene('empty', [])), { code: 'SCENARIO_LIMIT' });
  assert.throws(
    () => normalizeScenario(scene('big', Array.from({ length: MAX_STEPS + 1 }, (_, tick) => ({ tick })))),
    { code: 'SCENARIO_LIMIT' },
  );
  assert.throws(() => normalizeScenario(scene('bad-slots', [{ tick: 0 }], [1, 2, 3])), { code: 'SCENARIO_SLOTS' });
});

test('离线收件、手动覆盖及复电不等同于真正接受新公告', () => {
  const scenario = normalizeScenario(scene('shift', [
    { tick: 0 },
    { tick: 1, bulletin: night(4, 10) },
    { tick: 2, radio: false, bulletin: night(8, 50), manual: true },
    { tick: 3, reboot: true },
    { tick: 4, manual: false },
    { tick: 10 },
    { tick: 11, radio: true, bulletin: { status: 'open', revision: 7, expires: 20 } },
  ]));
  assert.deepEqual(expectations(scenario).map(row => [row.status, row.revision, row.reason, row.bulletin.disposition]), [
    [STATUS.unknown, 0, 'no-confirmed-bulletin', 'idle'],
    [STATUS.night, 4, 'confirmed-bulletin', 'accepted'],
    [STATUS.closed, 0, 'manual-closure', 'not-delivered'],
    [STATUS.closed, 0, 'manual-closure', 'idle'],
    [STATUS.night, 4, 'last-confirmed-offline', 'idle'],
    [STATUS.unknown, 0, 'bulletin-expired', 'idle'],
    [STATUS.open, 7, 'confirmed-bulletin', 'accepted'],
  ]);
});

test('重复、历史冲突和当前冲突保留不同证据含义', () => {
  const policy = new ShiftPolicy();
  const confirm = (tick, revision, status, expires) => policy.accept({ tick, bulletin: { revision, status, expires } });
  assert.equal(confirm(1, 3, STATUS.open, 40).revision, 3);
  assert.equal(confirm(2, 6, STATUS.night, 50).revision, 6);
  assert.equal(confirm(3, 6, STATUS.night, 50).bulletin.disposition, 'repeat');
  const oldConflict = confirm(4, 3, STATUS.closed, 40);
  assert.equal(oldConflict.bulletin.disposition, 'conflict');
  assert.equal(oldConflict.revision, 6);
  const contradiction = confirm(5, 6, STATUS.closed, 50);
  assert.equal(contradiction.status, STATUS.unknown);
  assert.equal(contradiction.reason, 'bulletin-conflict');
  assert.equal(confirm(6, 7, STATUS.open, 6).bulletin.disposition, 'expired-arrival');
  assert.equal(confirm(7, 6, STATUS.night, 50).status, STATUS.unknown);
  assert.equal(confirm(8, 8, STATUS.closed, 50).revision, 8);
});

test('场景文件读入拒绝非法 UTF-8 与无关路径内容', async t => {
  const path = await mkdtemp(join(tmpdir(), 'snowline-source-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  const input = join(path, 'scene.json');
  await writeFile(input, Buffer.from([0xc0, 0x80]));
  await assert.rejects(loadScenario(input), { code: 'JSON' });
  await assert.rejects(loadScenario(path), { code: 'FILE_KIND' });
  await writeFile(input, JSON.stringify(scene('recovered', [{ tick: 99 }])));
  assert.equal((await loadScenario(input)).frames[0].tick, 99);
});
