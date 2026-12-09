import { digest, need, readLocal } from '../lib/proof.js';

export const MAX_IMAGE_BYTES = 512 * 1024;
export const ABI_SECTION = 'snowline.notice.v1';
export const MAX_MEMORY = 4 * 65536;

const prefix = Buffer.from([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
const i32 = 0x7f;
const api = {
  read: { args: [i32], results: [i32] },
  send: { args: [i32, i32], results: [i32] },
  fetch: { args: [i32], results: [i32] },
  save: { args: [i32, i32], results: [i32] },
  mark: { args: [i32, i32, i32], results: [i32] },
};
const sectionsAllowed = new Map([[1, 1], [2, 2], [3, 3], [5, 4], [6, 5], [7, 6], [12, 7], [10, 8], [11, 9]]);
const displayId = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$/u;

class Slice {
  constructor(bytes) {
    this.bytes = bytes;
    this.offset = 0;
  }

  byte() {
    need(this.offset < this.bytes.length, 'IMAGE_TRUNCATED', '二进制字段不完整');
    return this.bytes[this.offset++];
  }

  take(length) {
    need(length <= this.bytes.length - this.offset, 'IMAGE_TRUNCATED', '二进制区段超出文件范围');
    const result = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return result;
  }

  u32() {
    let result = 0;
    for (let index = 0; index < 5; index += 1) {
      const byte = this.byte();
      need(index < 4 || byte <= 15, 'IMAGE_LEB', '无符号整数超出 32 位');
      result += (byte & 0x7f) * (2 ** (index * 7));
      if ((byte & 0x80) === 0) return result;
    }
    throw new Error('unreachable');
  }

  name() {
    const size = this.u32();
    need(size <= 96, 'IMAGE_NAME', '名称超出工位限制');
    const bytes = this.take(size);
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      need(false, 'IMAGE_NAME', '名称无效');
    }
  }

  vector(limit, item) {
    const count = this.u32();
    need(count <= limit, 'IMAGE_LIMIT', '二进制向量超出工位限制');
    return Array.from({ length: count }, item);
  }

  end() {
    need(this.done, 'IMAGE_STRUCTURE', '二进制字段含额外字节');
  }

  get done() {
    return this.offset === this.bytes.length;
  }
}

function sameSignature(actual, expected) {
  return actual && actual.args.join(',') === expected.args.join(',')
    && actual.results.join(',') === expected.results.join(',');
}

function readTypes(section) {
  return section.vector(256, () => {
    need(section.byte() === 0x60, 'IMAGE_ABI', '仅支持普通函数类型');
    const args = section.vector(16, () => section.byte());
    const results = section.vector(4, () => section.byte());
    return { args, results };
  });
}

function readImports(section, types) {
  const names = new Set();
  return section.vector(Object.keys(api).length, () => {
    const namespace = section.name();
    const name = section.name();
    const kind = section.byte();
    need(
      namespace === 'panel' && Object.hasOwn(api, name) && kind === 0 && !names.has(name),
      'IMAGE_IMPORT', '固件请求非声明的宿主接口', name,
    );
    const type = section.u32();
    need(sameSignature(types[type], api[name]), 'IMAGE_ABI', '宿主函数签名不符', name);
    names.add(name);
    return { name, type };
  });
}

function readMemory(section) {
  const count = section.u32();
  need(count === 1 && section.u32() === 1, 'IMAGE_MEMORY', '仅允许一段具有固定上限的非共享内存');
  const min = section.u32();
  const max = section.u32();
  need(min >= 1 && min <= max && max * 65536 <= MAX_MEMORY, 'IMAGE_MEMORY', '内存计划超出工位上限');
  return { min, max };
}

function readExports(section) {
  return section.vector(4, () => ({
    name: section.name(), kind: section.byte(), index: section.u32(),
  }));
}

function readMetadata(section) {
  const size = section.bytes.length - section.offset;
  need(size <= 1024, 'IMAGE_METADATA', '固件描述超过上限');
  let metadata;
  try {
    metadata = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(section.take(size)));
  } catch {
    need(false, 'IMAGE_METADATA', '固件描述必须是 UTF-8 JSON');
  }
  need(
    metadata?.abi === 1 && typeof metadata.build === 'string' && displayId.test(metadata.build)
      && Number.isInteger(metadata.window?.offset) && metadata.window.offset >= 0
      && Number.isInteger(metadata.window?.length) && metadata.window.length >= 1 && metadata.window.length <= 256,
    'IMAGE_METADATA', '固件描述缺少版本、构建标识或合规观察窗口',
  );
  return { abi: 1, build: metadata.build, window: { offset: metadata.window.offset, length: metadata.window.length } };
}

export function parseImage(input) {
  const bytes = Buffer.from(input);
  need(bytes.length <= MAX_IMAGE_BYTES, 'IMAGE_LIMIT', '固件文件超出长度限制');
  const body = new Slice(bytes);
  need(body.take(8).equals(prefix), 'IMAGE_MAGIC', '无效的 WebAssembly v1 标头');
  let metadata;
  let types = [];
  let imports = [];
  let functions = [];
  let memory;
  let exports = [];
  let last = 0;
  let sections = 0;
  while (!body.done) {
    sections += 1;
    need(sections <= 64, 'IMAGE_LIMIT', '二进制区段数超出限制');
    const id = body.byte();
    const section = new Slice(body.take(body.u32()));
    if (id === 0) {
      if (section.name() === ABI_SECTION) {
        need(!metadata, 'IMAGE_METADATA', '固件描述重复');
        metadata = readMetadata(section);
      }
      continue;
    }
    const position = sectionsAllowed.get(id);
    need(position > last, 'IMAGE_SECTION', '固件含禁用、重复或次序错误的二进制区段', id);
    last = position;
    switch (id) {
      case 1: types = readTypes(section); break;
      case 2: imports = readImports(section, types); break;
      case 3: functions = section.vector(1024, () => section.u32()); break;
      case 5: memory = readMemory(section); break;
      case 7: exports = readExports(section); break;
      default: continue;
    }
    section.end();
  }
  need(memory && metadata, 'IMAGE_METADATA', '必须提供受限内存和工位固件描述');
  need(metadata.window.offset + metadata.window.length <= memory.min * 65536, 'IMAGE_MEMORY', '观察窗口未落入初始内存');
  const exportedMemory = exports.find(item => item.name === 'memory');
  const step = exports.find(item => item.name === 'step');
  need(
    exports.length === 2 && exportedMemory?.kind === 2 && exportedMemory.index === 0
      && step?.kind === 0 && step.index >= imports.length
      && sameSignature(types[functions[step.index - imports.length]], { args: [], results: [] }),
    'IMAGE_ABI', '固件必须导出 memory 和无参数无返回值的 step',
  );
  need(WebAssembly.validate(bytes), 'IMAGE_INVALID', '运行时不接受固件二进制');
  return { digest: digest(bytes), bytes, metadata, memory, imports: imports.map(x => x.name) };
}

export async function loadImage(path) {
  return parseImage(await readLocal(path, MAX_IMAGE_BYTES));
}
