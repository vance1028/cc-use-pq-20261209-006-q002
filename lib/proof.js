import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

export class BenchError extends Error {
  constructor(code, message, at) {
    super(message);
    this.name = 'BenchError';
    this.code = code;
    if (at !== undefined) this.at = at;
  }
}

export function need(condition, code, message, at) {
  if (!condition) throw new BenchError(code, message, at);
}

export function describe(error) {
  return { error: error.code ?? 'LOCAL_IO', message: error.message, ...(error.at === undefined ? {} : { at: error.at }) };
}

export function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export const hashPattern = /^[0-9a-f]{64}$/u;

export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key =>
      JSON.stringify(key) + ':' + canonical(value[key]),
    ).join(',') + '}';
  }
  return JSON.stringify(value);
}

export function identity(value) {
  return digest(canonical(value));
}

export async function readLocal(path, limit) {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const file = await open(path, flags);
  try {
    const stat = await file.stat();
    need(stat.isFile(), 'FILE_KIND', '输入必须是普通本地文件');
    need(stat.size <= limit, 'FILE_LIMIT', '输入文件超出长度限制');
    const bytes = Buffer.alloc(stat.size);
    let consumed = 0;
    while (consumed < bytes.length) {
      const { bytesRead } = await file.read(bytes, consumed, bytes.length - consumed, consumed);
      need(bytesRead > 0, 'FILE_CHANGED', '文件在读取时缩短');
      consumed += bytesRead;
    }
    const extra = Buffer.alloc(1);
    need((await file.read(extra, 0, 1, consumed)).bytesRead === 0, 'FILE_CHANGED', '文件在读取时增长');
    return bytes;
  } finally {
    await file.close();
  }
}

export async function readJson(path, limit) {
  const bytes = await readLocal(path, limit);
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new BenchError('JSON', '输入必须是有效的 UTF-8 JSON');
  }
}
