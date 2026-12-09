import { canonical, need } from '../lib/proof.js';

function digestShape(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
}

function compareTick(original, sample) {
  if (!sample || !original) return ['availability'];
  if (original.tick !== sample.tick) return ['tick'];
  const out = [];
  if (original.focus !== sample.focus) out.push('verdict');
  if (canonical(original.expectation) !== canonical(sample.expectation)) out.push('obligation');
  if (canonical(original.observed) !== canonical(sample.observed)) out.push('display');
  if (canonical(original.attempted) !== canonical(sample.attempted)) out.push('request');
  const prior = original.observation;
  const next = sample.observation;
  if (Boolean(prior) !== Boolean(next)) out.push('availability');
  if (!prior || !next) return out;
  if (canonical(prior.slots) !== canonical(next.slots)) out.push('flash');
  if (canonical(prior.memory) !== canonical(next.memory)) out.push('memory');
  if (canonical(prior.bus) !== canonical(next.bus)) out.push('bus');
  if (canonical(prior.acknowledgement) !== canonical(next.acknowledgement)) out.push('ack');
  if (canonical(prior.fault) !== canonical(next.fault)) out.push('fault');
  return out;
}

export function sourceMatches(report, image, scenario) {
  need(digestShape(report?.artifact?.digest) && digestShape(report?.scenario?.digest),
    'REPLAY_SOURCE', '原档缺少可核对的材料标识');
  const differences = [];
  if (report.artifact.digest !== image.digest) differences.push('image');
  if (report.scenario.digest !== scenario.digest) differences.push('scenario');
  need(differences.length === 0, 'REPLAY_SOURCE', '材料与档案所列的固定来源不一致', differences);
}

export function rediscovery(original, replayed) {
  if (original.digest === replayed.digest) {
    return {
      result: 'reproduced', frames: original.records.length,
      report: original.digest, firstDifferent: null, witnesses: [],
    };
  }
  const witnesses = [];
  let count = 0;
  const frameCount = Math.max(original.records.length, replayed.records.length);
  for (let index = 0; index < frameCount; index += 1) {
    const before = original.records[index];
    const after = replayed.records[index];
    const channels = compareTick(before, after);
    if (channels.length === 0) continue;
    count += 1;
    if (witnesses.length < 12) {
      witnesses.push({ index, tick: before?.tick ?? after?.tick ?? null, channels });
    }
  }
  return {
    result: 'different',
    report: original.digest,
    replayed: replayed.digest,
    frames: frameCount,
    differences: count,
    firstDifferent: witnesses[0] ?? null,
    witnesses,
    endBoundary: {
      stored: original.stopped, replayed: replayed.stopped,
      same: canonical(original.stopped) === canonical(replayed.stopped),
    },
  };
}
