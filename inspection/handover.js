import { STATUS, STATUS_NAME } from '../bench/scenario.js';
import { need } from '../lib/proof.js';

function screenAt(row) {
  if (!row.observation || row.observation.fault) return 'unverified';
  return STATUS_NAME[row.observed.status];
}

function statusAt(row) {
  const screen = screenAt(row);
  if (screen === 'unverified') return 'unobserved';
  if (row.focus === 'confirmed') return 'matched';
  const expectsClosure = [STATUS.unknown, STATUS.closed].includes(row.expectation.status);
  const showsAccess = screen === 'open' || screen === 'night';
  if (expectsClosure && showsAccess) return 'stale-access-notice';
  if (row.focus === 'waiting-screen' || row.focus === 'screen-rejected') return 'pending-hardware';
  return 'other-disagreement';
}

function conditionAt(row) {
  return {
    state: statusAt(row),
    required: STATUS_NAME[row.expectation.status],
    visible: screenAt(row),
    epoch: row.observation?.epoch ?? null,
    cause: row.expectation.reason,
  };
}

function sameCondition(left, right) {
  return left.state === right.state && left.required === right.required && left.visible === right.visible
    && left.epoch === right.epoch && left.cause === right.cause;
}

function newPeriod(row, tags) {
  return {
    ...tags,
    start: row.tick,
    lastObserved: row.tick,
    until: null,
    firstIndex: row.index,
    lastIndex: row.index,
    frames: 0,
    rejections: 0,
    blockedWrites: 0,
    observations: new Set(),
  };
}

function countRow(period, row) {
  period.frames += 1;
  period.lastObserved = row.tick;
  period.lastIndex = row.index;
  if (row.observation?.acknowledgement.kind === 'rejected') period.rejections += 1;
  for (const event of row.observation?.bus ?? []) {
    if (event.type === 'save' && !event.accepted) period.blockedWrites += 1;
  }
  if (row.observation?.memory.delta.state === 'changed') period.observations.add('memory-change');
  if (row.observation?.delivered) period.observations.add('bulletin-received');
  if (row.observation?.reboot) period.observations.add('module-reloaded');
  if (row.attempted) period.observations.add('request-attempted');
  if (row.observation?.acknowledgement.kind === 'applied') period.observations.add('screen-acknowledged');
}

function finalize(period) {
  return {
    ...period,
    nominalInterval: period.until === null ? null : period.until - period.start,
    observations: [...period.observations].sort(),
  };
}

export function periodsFor(report) {
  const periods = [];
  for (const row of report.records) {
    const condition = conditionAt(row);
    const tail = periods.at(-1);
    if (!tail || !sameCondition(tail, condition)) {
      if (tail) tail.until = row.tick;
      periods.push(newPeriod(row, condition));
    }
    countRow(periods.at(-1), row);
  }
  return periods.map(finalize);
}

function triggerFor(period) {
  if (period.state === 'stale-access-notice') return 'check-displayed-access';
  if (period.state === 'unobserved') return 'request-capture';
  if (period.state === 'pending-hardware') return 'check-display-ack';
  if (period.state === 'other-disagreement') return 'check-firmware-io';
  return null;
}

function nextBoundary(periods, index) {
  const first = periods[index];
  for (let i = index + 1; i < periods.length; i += 1) {
    const next = periods[i];
    if (next.state === 'matched') return { tick: next.start, evidence: 'matched-frame' };
    if (next.state === 'unobserved' || first.epoch !== next.epoch) {
      return { tick: next.start, evidence: 'continuity-lost' };
    }
  }
  return { tick: null, evidence: 'end-of-capture' };
}

export function handover(report, { start = 0, end = Number.MAX_SAFE_INTEGER } = {}) {
  need(Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end >= start,
    'HANDOVER_RANGE', '交接摘要的时刻范围无效');
  const source = periodsFor(report);
  const applicable = [];
  const tasks = [];
  const counts = {};
  for (const [index, period] of source.entries()) {
    if (period.start > end || period.lastObserved < start) continue;
    counts[period.state] = (counts[period.state] ?? 0) + 1;
    applicable.push(period);
    const trigger = triggerFor(period);
    if (!trigger) continue;
    tasks.push({
      trigger,
      startsAt: period.start,
      lastObserved: period.lastObserved,
      lastIndex: period.lastIndex,
      evidenceBoundary: nextBoundary(source, index),
    });
  }
  return {
    report: report.digest,
    station: report.scenario.station,
    stop: report.stopped,
    counts,
    periods: applicable,
    tasks,
  };
}
