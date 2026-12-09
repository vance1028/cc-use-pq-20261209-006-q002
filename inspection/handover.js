import { STATUS, STATUS_NAME, localTime } from '../bench/scenario.js';
import { canonical, need } from '../lib/proof.js';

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
    session: row.expectation.session ?? null,
    serving: row.expectation.serving ?? null,
  };
}

function sameCondition(left, right) {
  return left.state === right.state && left.required === right.required && left.visible === right.visible
    && left.epoch === right.epoch && left.cause === right.cause
    && left.session === right.session && canonical(left.serving) === canonical(right.serving);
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

function finalize(period, scoped) {
  const done = {
    ...period,
    nominalInterval: period.until === null ? null : period.until - period.start,
    observations: [...period.observations].sort(),
  };
  if (scoped) {
    done.local = {
      start: localTime(period.start),
      lastObserved: localTime(period.lastObserved),
      until: period.until === null ? null : localTime(period.until),
    };
  }
  return done;
}

export function periodsFor(report) {
  const scoped = Array.isArray(report.scenario.sessions);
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
  return periods.map(period => finalize(period, scoped));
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

function noticeView(row) {
  const bulletin = row.expectation.bulletin;
  return {
    tick: row.tick,
    local: localTime(row.tick),
    revision: bulletin.revision,
    status: STATUS_NAME[bulletin.status],
    disposition: bulletin.disposition,
  };
}

function sessionView(report, only) {
  return report.scenario.sessions
    .filter(session => !only || session.id === only)
    .map(session => {
      const notices = [];
      let lastServed = null;
      for (const row of report.records) {
        const expectation = row.expectation;
        if ((expectation.serving ?? []).includes(session.id)) {
          lastServed = {
            tick: row.tick,
            local: localTime(row.tick),
            status: expectation.status,
            revision: expectation.revision,
            reason: expectation.reason,
          };
        }
        const bulletin = expectation.bulletin;
        if (!bulletin || bulletin.disposition === 'idle') continue;
        let scope = null;
        if (bulletin.session === session.id) scope = 'declared';
        else if (bulletin.lane === session.id) scope = 'inferred';
        else if ((bulletin.candidates ?? []).includes(session.id)) scope = 'ambiguous';
        if (!scope) continue;
        notices.push({ ...noticeView(row), scope });
      }
      return {
        id: session.id,
        window: {
          opens: session.opens,
          closes: session.closes,
          opensLocal: localTime(session.opens),
          closesLocal: localTime(session.closes),
        },
        notices,
        lastServed,
      };
    });
}

function unscopedNotices(report, only) {
  const out = [];
  for (const row of report.records) {
    const bulletin = row.expectation.bulletin;
    if (!bulletin || !['ambiguous-scope', 'no-serving-session'].includes(bulletin.disposition)) continue;
    const serving = row.expectation.serving ?? [];
    if (only && !serving.includes(only)) continue;
    out.push({ ...noticeView(row), serving });
  }
  return out;
}

export function handover(report, { start = 0, end = Number.MAX_SAFE_INTEGER, session } = {}) {
  need(Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end >= start,
    'HANDOVER_RANGE', '交接摘要的时刻范围无效');
  const sessions = Array.isArray(report.scenario.sessions) ? report.scenario.sessions : null;
  if (session !== undefined) {
    need(Boolean(sessions?.some(item => item.id === session)), 'HANDOVER_SESSION', '未知营业场次', session);
  }
  const source = periodsFor(report);
  const inRange = period => period.start <= end && period.lastObserved >= start;
  const inSession = period => session === undefined || (period.serving ?? []).includes(session);
  const applicable = [];
  const tasks = [];
  const counts = {};
  for (const [index, period] of source.entries()) {
    if (!inRange(period) || !inSession(period)) continue;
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
  const body = {
    report: report.digest,
    station: report.scenario.station,
    stop: report.stopped,
    counts,
    periods: applicable,
    tasks,
  };
  if (sessions) {
    body.sessions = sessionView(report, session);
    body.unscopedNotices = unscopedNotices(report, session);
  }
  return body;
}
