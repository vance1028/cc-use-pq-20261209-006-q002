import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadImage } from '../image/wasm.js';
import { loadScenario } from '../bench/scenario.js';
import { operate } from '../bench/run.js';
import { inspectRun } from '../inspection/observations.js';
import { contrastReports } from '../inspection/contrast.js';
import { EvidenceShelf, verifyReceipt } from '../inspection/custody.js';
import { rediscovery, sourceMatches } from '../inspection/provenance.js';
import { handover } from '../inspection/handover.js';
import { locate, viewTimeline } from '../inspection/timeline.js';
import { describe, need, readJson } from '../lib/proof.js';

const navigation = [
  'Snowline 雪场告示终端离线取证',
  '  image --file FILE',
  '  run --image FILE --scenario FILE --shelf DIR',
  '  list --shelf DIR',
  '  show --shelf DIR --report DIGEST',
  '  timeline --shelf DIR --report DIGEST [--start N] [--end N] [--after N] [--limit N] [--focus NAME] [--details]',
  '  locate --shelf DIR --report DIGEST --tick N [--radius N]',
  '  handover --shelf DIR --report DIGEST [--start N] [--end N] [--session ID]',
  '  compare --shelf DIR --base DIGEST --trial DIGEST',
  '  verify --shelf DIR --report DIGEST --receipt FILE [--image FILE --scenario FILE]',
].join('\n');

const entries = {
  image: { required: ['file'] },
  run: { required: ['image', 'scenario', 'shelf'] },
  list: { required: ['shelf'] },
  show: { required: ['shelf', 'report'] },
  timeline: { required: ['shelf', 'report'], optional: ['start', 'end', 'after', 'limit', 'focus'], flags: ['details'] },
  locate: { required: ['shelf', 'report', 'tick'], optional: ['radius'] },
  handover: { required: ['shelf', 'report'], optional: ['start', 'end', 'session'] },
  compare: { required: ['shelf', 'base', 'trial'] },
  verify: { required: ['shelf', 'report', 'receipt'], optional: ['image', 'scenario'] },
};

function parse(command, args) {
  need(Object.hasOwn(entries, command), 'OPTIONS', '未知工位命令');
  const entry = entries[command];
  const stringKeys = [...entry.required, ...(entry.optional ?? [])];
  const options = Object.fromEntries([
    ...stringKeys.map(key => [key, { type: 'string' }]),
    ...(entry.flags ?? []).map(key => [key, { type: 'boolean' }]),
  ]);
  let result;
  try {
    result = parseArgs({ args, options, strict: true, tokens: true });
  } catch (error) {
    need(false, 'OPTIONS', error.message);
  }
  const names = new Set();
  for (const token of result.tokens) {
    need(!names.has(token.name), 'OPTIONS', '同一选项不得重复', token.name);
    names.add(token.name);
  }
  for (const key of entry.required) need(result.values[key], 'OPTIONS', '缺少必填选项', key);
  return result.values;
}

function nonnegative(raw, key) {
  if (raw === undefined) return undefined;
  need(/^(0|[1-9]\d*)$/u.test(raw) && Number.isSafeInteger(Number(raw)), 'OPTIONS', '需要非负整数', key);
  return Number(raw);
}

async function replay(options, expected) {
  const [image, scenario] = await Promise.all([loadImage(options.image), loadScenario(options.scenario)]);
  if (expected) sourceMatches(expected, image, scenario);
  const run = await operate(image, scenario);
  return inspectRun(image, scenario, run);
}

async function check(store, options) {
  need(Boolean(options.image) === Boolean(options.scenario), 'OPTIONS', '现场源文件须和镜像同时提供');
  const stored = await store.read(options.report);
  const presented = await readJson(options.receipt, 4096);
  verifyReceipt(presented, stored.report);
  if (!options.image) return { receipt: stored.receipt, checked: 'shelf' };
  const rerun = await replay(options, stored.report);
  const reproduction = rediscovery(stored.report, rerun);
  need(reproduction.result === 'reproduced', 'REPLAY_MISMATCH', '实际重新执行与同一凭证的记录不一致', reproduction);
  return { receipt: stored.receipt, checked: 'replay', reproduction };
}

export async function runCli(input) {
  const [command, ...args] = input;
  if (!command || command === '--help') return navigation;
  const options = parse(command, args);
  if (command === 'image') {
    const { bytes, ...proof } = await loadImage(options.file);
    return { ...proof, byteLength: bytes.length };
  }
  const store = new EvidenceShelf(options.shelf);
  if (command === 'run') {
    const report = await replay(options);
    return { ...await store.commit(report), summary: report.summary, stopped: report.stopped };
  }
  if (command === 'list') return { reports: await store.list() };
  if (command === 'verify') return check(store, options);
  if (command === 'compare') {
    const [a, b] = await Promise.all([store.read(options.base), store.read(options.trial)]);
    return contrastReports(a.report, b.report);
  }
  const { report, receipt } = await store.read(options.report);
  switch (command) {
    case 'show':
      return { receipt, summary: report.summary, stopped: report.stopped, artifact: report.artifact, scenario: report.scenario };
    case 'timeline':
      return viewTimeline(report, {
        start: nonnegative(options.start, 'start'), end: nonnegative(options.end, 'end'),
        after: nonnegative(options.after, 'after'), limit: nonnegative(options.limit, 'limit'),
        focus: options.focus, details: options.details,
      });
    case 'handover':
      return handover(report, {
        start: nonnegative(options.start, 'start'), end: nonnegative(options.end, 'end'),
        session: options.session,
      });
    case 'locate':
      return locate(report, nonnegative(options.tick, 'tick'), nonnegative(options.radius, 'radius'));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const answer = await runCli(process.argv.slice(2));
    process.stdout.write((typeof answer === 'string' ? answer : JSON.stringify(answer)) + '\n');
  } catch (error) {
    process.stderr.write(JSON.stringify(describe(error)) + '\n');
    process.exitCode = 1;
  }
}
