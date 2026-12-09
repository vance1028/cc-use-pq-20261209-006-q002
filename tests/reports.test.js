import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { demonstration, firmware, night, scene, writeFixtures } from '../fixtures/firmware.js';
import { normalizeScenario, STATUS } from '../bench/scenario.js';
import { operate } from '../bench/run.js';
import { parseImage } from '../image/wasm.js';
import { EvidenceShelf, receiptOf, verifyReport } from '../inspection/custody.js';
import { inspectRun } from '../inspection/observations.js';
import { contrastReports } from '../inspection/contrast.js';
import { locate, viewTimeline } from '../inspection/timeline.js';
import { rediscovery, sourceMatches } from '../inspection/provenance.js';
import { identity } from '../lib/proof.js';
import { runCli } from '../bin/main.js';

async function run(mode, body = demonstration) {
  const image = parseImage(firmware(mode));
  const scenario = normalizeScenario(body);
  return inspectRun(image, scenario, await operate(image, scenario));
}

async function shelf(t) {
  const root = await mkdtemp(join(tmpdir(), 'snowline-shelf-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, archive: new EvidenceShelf(root) };
}

test('并发重复封存共享同一凭证，半写入名字不会被列出', async t => {
  const { root, archive } = await shelf(t);
  const report = await run('retained');
  await writeFile(join(root, '.incoming-interrupted'), '{"format":');
  const receipts = await Promise.all(Array.from({ length: 9 }, () => archive.commit(report)));
  assert.equal(receipts.filter(row => row.reused).length, 8);
  assert.ok(receipts.every(row => row.receipt.scene === report.scenario.digest));
  assert.ok(receipts.every(row => row.receipt.report === report.digest));
  assert.deepEqual(await archive.list(), [report.digest]);
  assert.deepEqual((await archive.read(report.digest)).report, report);
  assert.deepEqual((await readdir(root)).sort(), ['.incoming-interrupted', report.digest + '.json']);
});

test('档案中有效 JSON 的替换仍会在读取及同址重试时被拒绝', async t => {
  const { root, archive } = await shelf(t);
  const report = await run('retained');
  const { receipt } = await archive.commit(report);
  const path = join(root, receipt.report + '.json');
  const saved = await readFile(path, 'utf8');
  const change = JSON.parse(saved);
  change.report.records[0].observed.status = STATUS.closed;
  await writeFile(path, JSON.stringify(change));
  await assert.rejects(archive.read(report.digest), { code: 'RECORD_DIGEST' });
  await assert.rejects(archive.commit(report), { code: 'RECORD_DIGEST' });
  const forgedReceipt = JSON.parse(saved);
  forgedReceipt.receipt.image = '0'.repeat(64);
  await writeFile(path, JSON.stringify(forgedReceipt));
  await assert.rejects(archive.read(report.digest), { code: 'RECEIPT_MISMATCH' });
  await writeFile(path, saved);
  assert.equal((await archive.read(report.digest)).receipt.report, report.digest);
});

test('报告内容即使摘要匹配也须顺序完整', async () => {
  const original = await run('volatile');
  const { digest: prior, ...body } = structuredClone(original);
  body.records[1].index = body.records[0].index;
  const rebuilt = { ...body, digest: identity(body) };
  assert.notEqual(rebuilt.digest, prior);
  assert.throws(() => verifyReport(rebuilt), { code: 'RECORD_FORMAT', at: 1 });
});

test('局部范围和游标保留可定位的明细证据链', async () => {
  const report = await run('retained');
  const first = viewTimeline(report, { start: 5, end: 12, limit: 2 });
  const second = viewTimeline(report, { start: 5, end: 12, limit: 2, after: first.nextAfter });
  assert.deepEqual(first.rows.map(row => row.tick), [5, 6]);
  assert.deepEqual(second.rows.map(row => row.tick), [7, 8]);
  assert.equal(second.report, first.report);
  assert.ok(first.rows.every(row => row.observation === undefined));
  const receipt = viewTimeline(report, { focus: 'screen-rejected', details: true });
  assert.equal(receipt.rows.length, 1);
  assert.equal(receipt.rows[0].observation.memory.after.bytes.length, 32);
  assert.equal(receipt.nextAfter, null);
  assert.throws(() => viewTimeline(report, { focus: 'loss' }), { code: 'TIMELINE_FOCUS' });
  assert.throws(() => viewTimeline(report, { limit: 201 }), { code: 'TIMELINE_PAGE' });
});

test('定位返回请求结局和调用发生前的宿主读数', async () => {
  const report = await run('retained', scene('locator', [
    { tick: 1, bulletin: night(4), ack: 'none' },
    { tick: 2, ack: 'previous' },
    { tick: 3, manual: true, ack: 'none' },
    { tick: 4, reboot: true, ack: 'rejected' },
  ]));
  const early = locate(report, 1);
  assert.deepEqual(early.requestPath.evidence, [{ tick: 2, outcome: 'applied' }]);
  assert.ok(early.inputEvidence.lastInputs.some(input => input.type === 'fetch' && input.slot === 0));
  assert.ok(early.inputEvidence.lastInputs.every(input => input.index < early.inputEvidence.firstSendIndex));
  assert.deepEqual(early.context.map(entry => entry.tick), [1, 2]);
  const beforeReboot = locate(report, 3);
  assert.deepEqual(beforeReboot.requestPath.evidence, [{ tick: 4, outcome: 'cleared-by-reboot' }]);
  assert.throws(() => locate(report, 100), { code: 'TIMELINE_TICK' });
  assert.throws(() => locate(report, 1, 30), { code: 'TIMELINE_RANGE' });
});

test('比较区分还未出现的屏幕回归和最早固件侧差异', async () => {
  const [before, after] = await Promise.all([run('retained'), run('volatile')]);
  const output = contrastReports(before, after);
  assert.deepEqual(output.summary.firstEvidence, { tick: 1, channel: 'retention' });
  assert.deepEqual(output.summary.firstVisible, { tick: 6, state: 'regressed' });
  assert.equal(output.changes[0].screen, 'confirmed');
  assert.equal(output.changes[0].baseline.screen.revision, 7);
  assert.equal(output.changes[0].candidate.screen.revision, 7);
  assert.equal(output.changes.find(row => row.tick === 6).candidate.screen.status, 0);

  const differentScene = await run('retained', scene('other', demonstration.frames));
  assert.throws(() => contrastReports(before, differentScene), { code: 'COMPARE_CONTEXT' });
});

test('比较只对有证据的存储与内存做判断，两个空窗口缺证不等同', async () => {
  const input = scene('observe-toggle', [
    { tick: 1, bulletin: night(2), observe: true },
    { tick: 3, observe: false },
  ]);
  const [baseline, trial] = await Promise.all([run('retained', input), run('retained', input)]);
  const result = contrastReports(baseline, trial);
  assert.deepEqual(result.changes.map(row => row.evidence), [
    { kind: 'same', channel: null }, { kind: 'insufficient', channel: 'memory-observation' },
  ]);
  assert.equal(result.summary.excluded, 1);
  assert.equal(result.summary.confirmed, 2);
  const fault = await run('trap', input);
  assert.equal(contrastReports(baseline, fault).summary.unavailable, 2);
});

test('原工况执行复验可独立定位差异，匹配材料不依赖文件名', async () => {
  const image = parseImage(firmware());
  const scenario = normalizeScenario(demonstration);
  const [first, second] = await Promise.all([run('retained'), run('retained')]);
  assert.equal(sourceMatches(first, image, scenario), undefined);
  assert.equal(rediscovery(first, second).result, 'reproduced');
  const wrong = parseImage(firmware('volatile', { name: 'retained' }));
  assert.throws(() => sourceMatches(first, wrong, scenario), { code: 'REPLAY_SOURCE', at: ['image'] });
  const observer = structuredClone(second);
  observer.records[0].observation.slots.after[1] = 4;
  observer.records[1].observation.memory.after.bytes = '01';
  observer.digest = '0'.repeat(64);
  const diff = rediscovery(first, observer);
  assert.deepEqual(diff.witnesses.map(item => [item.tick, item.channels]), [[1, ['flash']], [3, ['memory']]]);
  assert.equal(diff.differences, 2);
});

test('命令入口封存、验明收据、定位和拒绝跨来源重放', async t => {
  const { root } = await shelf(t);
  await writeFixtures(root);
  const store = join(root, 'store');
  const image = join(root, 'retained.wasm');
  const scenario = join(root, 'evening.json');
  const base = await runCli(['run', '--shelf', store, '--image', image, '--scenario', scenario]);
  const id = base.receipt.report;
  const details = await runCli(['show', '--shelf', store, '--report', id]);
  assert.equal(details.summary.counts['screen-rejected'], 1);
  const source = join(root, 'receipt.json');
  assert.deepEqual(base.receipt, receiptOf(await run('retained')));
  await writeFile(source, JSON.stringify(base.receipt));
  const verify = ['verify', '--shelf', store, '--report', id, '--receipt', source];
  assert.equal((await runCli(verify)).checked, 'shelf');
  assert.equal((await runCli([...verify, '--scenario', scenario, '--image', image])).checked, 'replay');
  await assert.rejects(
    runCli([...verify, '--scenario', scenario, '--image', join(root, 'volatile.wasm')]),
    { code: 'REPLAY_SOURCE' },
  );
  await assert.rejects(runCli([...verify, '--image', image]), { code: 'OPTIONS' });
  await assert.rejects(runCli(['locate', '--shelf', store, '--report', id, '--tick', '-1']), { code: 'OPTIONS' });
  await assert.rejects(runCli(['list', '--shelf', store, '--shelf', store]), { code: 'OPTIONS' });
  await assert.rejects(runCli(['unknown']), { code: 'OPTIONS' });
});
