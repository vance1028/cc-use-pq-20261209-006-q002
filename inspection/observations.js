import { identity, need } from '../lib/proof.js';
import { PORT, STATUS } from '../bench/scenario.js';
import { expectations } from './expectation.js';

const MAX_EXPLANATIONS = 12;

function matches(left, right) {
  return left.status === right.status && left.revision === right.revision;
}

function focusOf(row, rule) {
  if (!row) return 'unobserved';
  if (row.fault) return 'execution-fault';
  if (matches(row.screenAfter, rule)) return 'confirmed';
  const recentSend = row.requests.at(-1);
  if (recentSend && !matches(recentSend, rule)) return 'wrong-request';
  if (row.pending.length > 0) return 'waiting-screen';
  if (row.acknowledgement.kind === 'rejected') return 'screen-rejected';
  return 'missing-request';
}

function tracesFor(row, rule) {
  if (!row) return [{ code: 'no-completed-frame' }];
  const clues = [];
  const wasSupposedToDeliver = rule.bulletin.disposition !== 'idle'
    && rule.bulletin.disposition !== 'not-delivered';
  if (row.delivered !== wasSupposedToDeliver) clues.push({ code: 'bench-delivery-diverged' });
  if (row.reboot) clues.push({ code: 'fresh-module-instance', epoch: row.epoch });
  if (!row.radio) clues.push({ code: 'radio-offline' });
  if (rule.manual) {
    const read = row.bus.findIndex(event => event.type === 'read' && event.port === PORT.manual);
    clues.push(read >= 0 ? { code: 'manual-read', activity: read } : { code: 'manual-unread' });
  }
  const scope = rule.bulletin.disposition;
  if (scope === 'ambiguous-scope') clues.push({ code: 'scope-undetermined', candidates: rule.bulletin.candidates });
  if (scope === 'no-serving-session') clues.push({ code: 'no-serving-session' });
  if (scope === 'preview') clues.push({ code: 'next-session-preview', session: rule.bulletin.session });
  if (scope === 'session-ended') clues.push({ code: 'session-already-ended', session: rule.bulletin.session });
  for (const [activity, event] of row.bus.entries()) {
    if (event.type === 'save' && !event.accepted) {
      clues.push({ code: 'flash-write-refused', slot: event.slot, activity });
    }
    if (clues.length >= MAX_EXPLANATIONS - 2) break;
  }
  if (['rejected', 'stale'].includes(row.acknowledgement.kind)) {
    clues.push({ code: 'screen-' + row.acknowledgement.kind, request: row.acknowledgement.request });
  }
  if (!row.memory.before && !row.memory.after) clues.push({ code: 'memory-not-observed' });
  return clues;
}

function difference(before, after) {
  if (!before || !after) return { state: 'not-observed' };
  const a = Buffer.from(before.bytes, 'hex');
  const b = Buffer.from(after.bytes, 'hex');
  need(a.length === b.length && before.offset === after.offset, 'REPORT_MEMORY', '一帧的内存窗口范围变化');
  const changes = [];
  let range;
  let byteCount = 0;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      byteCount += 1;
      if (range?.to === before.offset + i) range.to += 1;
      else {
        range = { from: before.offset + i, to: before.offset + i + 1 };
        changes.push(range);
      }
    }
  }
  return { state: changes.length ? 'changed' : 'stable', byteCount, ranges: changes };
}

function obligationAt(rule, row, index, stop) {
  const focus = focusOf(row, rule);
  const expectation = {
    status: rule.status,
    revision: rule.revision,
    reason: rule.reason,
    bulletin: rule.bulletin,
  };
  if (rule.serving) {
    expectation.serving = rule.serving;
    expectation.session = rule.session;
  }
  if (rule.contenders) expectation.contenders = rule.contenders;
  return {
    index,
    tick: rule.tick,
    expectation,
    focus,
    observed: row?.screenAfter ?? null,
    attempted: row?.requests.at(-1) ?? null,
    notes: tracesFor(row, rule),
    observation: row ? {
      ...row,
      memory: { ...row.memory, delta: difference(row.memory.before, row.memory.after) },
    } : null,
    unavailable: row ? null : stop,
  };
}

function summaryOf(records) {
  const counts = {
    confirmed: 0,
    'wrong-request': 0,
    'waiting-screen': 0,
    'screen-rejected': 0,
    'missing-request': 0,
    'execution-fault': 0,
    unobserved: 0,
  };
  let firstUnconfirmed = null;
  let firstUnsafe = null;
  let observedMemory = 0;
  for (const record of records) {
    counts[record.focus] += 1;
    if (record.focus !== 'confirmed' && firstUnconfirmed === null) firstUnconfirmed = record.tick;
    if (record.observation?.memory.delta.state && record.observation.memory.delta.state !== 'not-observed') {
      observedMemory += 1;
    }
    const expected = record.expectation.status;
    const seen = record.observed?.status;
    if ((expected === STATUS.closed || expected === STATUS.unknown)
      && (seen === STATUS.open || seen === STATUS.night) && firstUnsafe === null
      && record.focus !== 'execution-fault') {
      firstUnsafe = record.tick;
    }
  }
  return { counts, firstUnconfirmed, firstUnsafe, observedMemory };
}

export function inspectRun(image, scenario, run) {
  need(run.rows.length <= scenario.frames.length, 'REPORT_LENGTH', '现场实测多于输入帧');
  const required = expectations(scenario);
  const records = required.map((rule, index) => {
    const actual = run.rows[index];
    need(!actual || actual.tick === rule.tick, 'REPORT_TICK', '现场帧与输入时刻不匹配');
    return obligationAt(rule, actual, index, run.stop);
  });
  const body = {
    schema: 1,
    scenario: {
      name: scenario.name, station: scenario.station, digest: scenario.digest,
      frameCount: scenario.frames.length,
      ...(scenario.sessions ? { sessions: scenario.sessions } : {}),
    },
    artifact: { build: image.metadata.build, digest: image.digest, abi: image.metadata.abi, window: image.metadata.window },
    stopped: run.stop,
    summary: summaryOf(records),
    records,
  };
  return { ...body, digest: identity(body) };
}
