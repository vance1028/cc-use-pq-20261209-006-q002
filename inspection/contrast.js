import { canonical, need } from '../lib/proof.js';

const STATE_FIELDS = ['radio', 'manual', 'epoch', 'delivered', 'reboot'];

function same(a, b) {
  return canonical(a) === canonical(b);
}

function requests(row) {
  return row.requests.map(({ status, revision }) => [status, revision]);
}

function evidenceAt(sample) {
  if (!sample) return null;
  return sample.bus.map(entry => {
    if (entry.type !== 'send') return entry;
    return { type: entry.type, status: entry.status, revision: entry.revision };
  });
}

function stageEvidence(base, candidate) {
  const a = base.observation;
  const b = candidate.observation;
  if (!a || !b || a.fault || b.fault) return { kind: 'insufficient', channel: 'execution' };
  for (const field of STATE_FIELDS) {
    need(a[field] === b[field], 'COMPARE_CONTEXT', '两次工位执行条件不同', { tick: base.tick, field });
  }
  if (!same(requests(a), requests(b))) return { kind: 'different', channel: 'request' };
  if (!same(a.slots.after, b.slots.after)) return { kind: 'different', channel: 'retention' };
  if (!same(evidenceAt(a), evidenceAt(b))) return { kind: 'different', channel: 'bus' };
  if (a.screenAfter.status !== b.screenAfter.status || a.screenAfter.revision !== b.screenAfter.revision) {
    return { kind: 'different', channel: 'visible-screen' };
  }
  const x = a.memory;
  const y = b.memory;
  if (!(x.before && x.after && y.before && y.after)) {
    return { kind: 'insufficient', channel: 'memory-observation' };
  }
  if (x.after.offset !== y.after.offset || x.after.bytes.length !== y.after.bytes.length) {
    return { kind: 'insufficient', channel: 'memory-layout' };
  }
  if (x.before.bytes !== y.before.bytes || x.after.bytes !== y.after.bytes) {
    return { kind: 'different', channel: 'memory' };
  }
  return { kind: 'same', channel: null };
}

function screenMeaning(base, candidate) {
  if (!base.observation || !candidate.observation || base.observation.fault || candidate.observation.fault) return 'unavailable';
  if (base.focus === 'confirmed' && candidate.focus !== 'confirmed') return 'regressed';
  if (base.focus !== 'confirmed' && candidate.focus === 'confirmed') return 'recovered';
  if (base.focus === 'confirmed' && candidate.focus === 'confirmed') return 'confirmed';
  return 'unconfirmed';
}

function sourceLink(row) {
  return {
    focus: row.focus,
    screen: row.observed,
    attempted: row.attempted,
    acknowledgement: row.observation?.acknowledgement ?? null,
  };
}

function compareOne(base, candidate) {
  need(base.tick === candidate.tick && same(base.expectation, candidate.expectation),
    'COMPARE_CONTEXT', '报告对同一场景的时刻或判据不同');
  return {
    tick: base.tick,
    evidence: stageEvidence(base, candidate),
    screen: screenMeaning(base, candidate),
    expected: base.expectation,
    baseline: sourceLink(base),
    candidate: sourceLink(candidate),
  };
}

export function contrastReports(baseline, candidate) {
  need(baseline.scenario.digest === candidate.scenario.digest
    && baseline.records.length === candidate.records.length
    && baseline.artifact.abi === candidate.artifact.abi,
  'COMPARE_CONTEXT', '需要相同的场站、场景及 ABI');
  const changes = baseline.records.map((row, index) => compareOne(row, candidate.records[index]));
  const totals = { regressed: 0, recovered: 0, confirmed: 0, unconfirmed: 0, unavailable: 0 };
  let firstEvidence = null;
  let firstVisible = null;
  let excluded = 0;
  for (const change of changes) {
    totals[change.screen] += 1;
    if (change.evidence.kind === 'insufficient') excluded += 1;
    if (!firstEvidence && change.evidence.kind === 'different') {
      firstEvidence = { tick: change.tick, channel: change.evidence.channel };
    }
    if (!firstVisible && ['regressed', 'recovered'].includes(change.screen)) {
      firstVisible = { tick: change.tick, state: change.screen };
    }
  }
  return {
    scenario: baseline.scenario,
    baseline: { report: baseline.digest, artifact: baseline.artifact },
    candidate: { report: candidate.digest, artifact: candidate.artifact },
    summary: { ...totals, firstEvidence, firstVisible, excluded },
    changes,
  };
}
