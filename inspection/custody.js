import { link, mkdir, open, readdir, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { canonical, hashPattern, identity, need, readJson } from '../lib/proof.js';

export const MAX_REPORT = 40 * 1024 * 1024;
const FORMAT = 'snowline-inspection-1';

function validDigest(value) {
  return typeof value === 'string' && hashPattern.test(value);
}

export function verifyReport(report, expected) {
  need(report && report.schema === 1
    && validDigest(report.digest) && validDigest(report.scenario?.digest) && validDigest(report.artifact?.digest)
    && Array.isArray(report.records) && report.records.length === report.scenario.frameCount
    && (report.scenario.sessions === undefined || Array.isArray(report.scenario.sessions)),
  'RECORD_FORMAT', '档案报告头或记录数量不符合格式');
  const { digest, ...body } = report;
  need(identity(body) === digest && (expected === undefined || digest === expected),
    'RECORD_DIGEST', '档案报告与凭证摘要不一致');
  let lastTick = -1;
  for (const [index, frame] of body.records.entries()) {
    need(frame && frame.index === index && Number.isInteger(frame.tick) && frame.tick > lastTick
      && typeof frame.focus === 'string' && frame.expectation && Array.isArray(frame.notes)
      && (frame.observation === null || Array.isArray(frame.observation?.bus)),
    'RECORD_FORMAT', '档案帧不符合格式', index);
    lastTick = frame.tick;
  }
  return report;
}

export function receiptOf(report) {
  return {
    format: FORMAT,
    report: report.digest,
    image: report.artifact.digest,
    scene: report.scenario.digest,
    station: report.scenario.station,
    frameCount: report.records.length,
  };
}

export function verifyReceipt(receipt, report) {
  const expected = receiptOf(report);
  need(canonical(receipt) === canonical(expected), 'RECEIPT_MISMATCH', '凭证与当前报告的镜像、场景或范围不相符');
  return expected;
}

async function sync(root) {
  if (process.platform === 'win32') return;
  const directory = await open(root, 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

function archivePath(root, id) {
  need(validDigest(id), 'RECORD_ID', '档案标识必须是小写 SHA-256');
  return join(root, id + '.json');
}

export class EvidenceShelf {
  constructor(root) {
    this.root = root;
  }

  async read(id) {
    const path = archivePath(this.root, id);
    const record = await readJson(path, MAX_REPORT);
    need(record?.format === FORMAT, 'RECORD_FORMAT', '档案容器格式不完整');
    verifyReport(record.report, id);
    return { report: record.report, receipt: verifyReceipt(record.receipt, record.report) };
  }

  async commit(report) {
    verifyReport(report);
    const path = archivePath(this.root, report.digest);
    const receipt = receiptOf(report);
    const bytes = Buffer.from(canonical({ format: FORMAT, receipt, report }) + '\n');
    need(bytes.length <= MAX_REPORT, 'RECORD_SIZE', '档案超过工位封存上限');
    await mkdir(this.root, { recursive: true });
    const staged = join(this.root, '.incoming-' + randomUUID());
    const file = await open(staged, 'wx', 0o600);
    let reused = false;
    try {
      try {
        await file.writeFile(bytes);
        await file.sync();
      } finally {
        await file.close();
      }
      try {
        await link(staged, path);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const prior = await this.read(report.digest);
        verifyReceipt(receipt, prior.report);
        reused = true;
      }
      await sync(this.root);
    } finally {
      await unlink(staged);
    }
    return { receipt, reused };
  }

  async list() {
    try {
      const files = await readdir(this.root, { withFileTypes: true });
      return files
        .filter(file => file.isFile() && file.name.endsWith('.json') && validDigest(file.name.slice(0, -5)))
        .map(file => file.name.slice(0, -5))
        .sort();
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }
}
