import { need } from '../lib/proof.js';

const focusOptions = new Set([
  'confirmed', 'wrong-request', 'waiting-screen', 'screen-rejected',
  'missing-request', 'execution-fault', 'unobserved',
]);

function assertRange(start, end) {
  need(
    Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start <= end,
    'TIMELINE_RANGE', '观察范围必须为有效非负整数',
  );
}

function summary(row) {
  return {
    index: row.index, tick: row.tick, expectation: row.expectation, focus: row.focus,
    observed: row.observed, attempted: row.attempted, notes: row.notes,
    epoch: row.observation?.epoch ?? null,
    acknowledgement: row.observation?.acknowledgement ?? null,
  };
}

export function viewTimeline(report, options = {}) {
  const {
    start = 0, end = Number.MAX_SAFE_INTEGER, after = -1, limit = 50,
    focus, details = false,
  } = options;
  assertRange(start, end);
  need(Number.isInteger(after) && after >= -1 && Number.isInteger(limit) && limit > 0 && limit <= 200,
    'TIMELINE_PAGE', '明细页范围超出限制');
  need(focus === undefined || focusOptions.has(focus), 'TIMELINE_FOCUS', '未知现场结果');
  const selected = [];
  let nextAfter = null;
  for (const row of report.records) {
    if (row.index <= after || row.tick < start || row.tick > end || (focus && row.focus !== focus)) continue;
    if (selected.length === limit) {
      nextAfter = selected.at(-1).index;
      break;
    }
    selected.push(details ? row : summary(row));
  }
  return { report: report.digest, nextAfter, rows: selected };
}

function explainPending(record, records) {
  const latest = record.attempted;
  if (!latest) return null;
  const trail = [];
  for (let i = record.index; i < records.length; i += 1) {
    const row = records[i];
    const event = row.observation?.acknowledgement;
    if (!row.observation || row.observation.fault) {
      trail.push({ tick: row.tick, outcome: 'evidence-ended' });
      break;
    }
    if (row.observation.epoch !== latest.epoch) {
      trail.push({ tick: row.tick, outcome: 'cleared-by-reboot' });
      break;
    }
    if (event.request === latest.request) {
      trail.push({ tick: row.tick, outcome: event.kind });
      break;
    }
    if (!row.observation.pending.includes(latest.request)) {
      trail.push({ tick: row.tick, outcome: 'superseded' });
      break;
    }
  }
  return { request: latest.request, evidence: trail, stillPendingAtEnd: !trail.length };
}

function firstStableRead(record) {
  const frame = record.observation;
  if (!frame) return null;
  const anchor = frame.bus.findIndex(entry => entry.type === 'send');
  const available = frame.bus.slice(0, anchor >= 0 ? anchor : frame.bus.length);
  return {
    lastInputs: available.map((activity, index) => ({ ...activity, index }))
      .filter(activity => ['read', 'fetch', 'mark'].includes(activity.type)),
    firstSendIndex: anchor >= 0 ? anchor : null,
  };
}

export function locate(report, tick, radius = 1) {
  assertRange(tick, tick);
  need(Number.isInteger(radius) && radius >= 0 && radius <= 12, 'TIMELINE_RANGE', '前后观察范围超出限制');
  const row = report.records.find(record => record.tick === tick);
  need(row, 'TIMELINE_TICK', '当前凭证未记录该时刻', tick);
  const windowStart = Math.max(0, row.index - radius);
  const windowEnd = Math.min(report.records.length, row.index + radius + 1);
  let stateChanged = null;
  for (let i = row.index - 1; i >= 0; i -= 1) {
    const previous = report.records[i];
    if (previous.observed?.status !== row.observed?.status || previous.observed?.revision !== row.observed?.revision) {
      stateChanged = previous.tick;
      break;
    }
  }
  return {
    report: report.digest,
    selected: row,
    context: report.records.slice(windowStart, windowEnd).map(summary),
    lastDifferentScreen: stateChanged,
    requestPath: explainPending(row, report.records),
    inputEvidence: firstStableRead(row),
  };
}
