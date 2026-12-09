import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export function uint(n) {
  const parts = [];
  do {
    const lower = n & 127;
    n = Math.floor(n / 128);
    parts.push(lower | (n > 0 ? 128 : 0));
  } while (n > 0);
  return parts;
}

function sint(n) {
  const parts = [];
  for (;;) {
    const lower = n & 127;
    n >>= 7;
    if ((n === 0 && !(lower & 64)) || (n === -1 && (lower & 64))) {
      parts.push(lower);
      return parts;
    }
    parts.push(lower | 128);
  }
}

export const block = (id, payload) => [id, ...uint(payload.length), ...payload];
const array = items => [...uint(items.length), ...items.flat()];
const str = s => {
  const bytes = [...Buffer.from(s)];
  return [...uint(bytes.length), ...bytes];
};
const byte = 0x7f;
const literal = n => [0x41, ...sint(n)];
const call = n => [0x10, ...uint(n)];
const local = n => [0x20, n];
const set = n => [0x21, n];
const drop = [0x1a];
const eqz = [0x45];
const gt = [0x4b];
const ge = [0x4e];
const and = [0x71];
const branch = body => [0x04, 0x40, ...body, 0x0b];
const writeWord = (offset, value) => [...literal(offset), ...value, 0x36, 2, 0];
const fetch = (slot, target) => [...literal(slot), ...call(2), ...set(target)];
const read = (port, target) => [...literal(port), ...call(0), ...set(target)];
const save = (slot, source) => [...literal(slot), ...local(source), ...call(3), ...drop];
const clear = index => [...literal(0), ...set(index)];

function instructions(mode) {
  if (mode === 'loop') return [0x03, 0x40, 0x0c, 0, 0x0b];
  if (mode === 'trap') return [0x00];
  if (mode === 'bad-mark') return [...literal(128), ...literal(4), ...literal(7), ...call(4), ...drop];
  if (mode === 'saturate') {
    return Array.from({ length: 65 }, () => [...literal(0), ...call(0), ...drop]).flat();
  }
  const stable = mode !== 'volatile';
  // Locals hold accepted revision/status/lease, incoming revision/lease, clock, and output status/revision.
  const load = stable ? [
    ...fetch(0, 0), ...fetch(1, 1), ...fetch(2, 2),
  ] : [
    ...literal(0), 0x28, 2, 0, ...set(0),
    ...literal(4), 0x28, 2, 0, ...set(1),
    ...literal(8), 0x28, 2, 0, ...set(2),
  ];
  const saveAll = stable ? [...save(1, 1), ...save(2, 2), ...save(0, 0)] : [];
  return [
    ...load,
    ...read(5, 5),
    ...literal(0), ...call(0), ...branch([
      ...read(1, 3), ...read(3, 4),
      ...local(3), ...local(0), ...gt,
      ...local(4), ...local(5), ...gt, ...and,
      ...branch([
        ...read(2, 1), ...local(3), ...set(0), ...local(4), ...set(2),
        ...saveAll,
      ]),
    ]),
    ...writeWord(0, local(0)), ...writeWord(4, local(1)), ...writeWord(8, local(2)),
    ...clear(6), ...clear(7),
    ...local(2), ...local(5), ...gt, ...branch([
      ...local(1), ...set(6), ...local(0), ...set(7),
    ]),
    ...literal(4), ...call(0), ...branch([
      ...literal(1), ...set(6), ...clear(7),
    ]),
    ...writeWord(12, local(6)),
    ...literal(0), ...literal(16), ...literal(1), ...call(4), ...drop,
    ...local(6), ...local(7), ...call(1), ...drop,
  ];
}

export function firmware(mode = 'retained', {
  name = mode, imports = ['read', 'send', 'fetch', 'save', 'mark'],
  importNamespace = 'panel', pages = [1, 2], metadata = {}, extra = [],
} = {}) {
  const type = (args, results) => [0x60, ...array(args), ...array(results)];
  const labels = [0, 1, 0, 1, 2];
  const host = imports.map((value, i) => [
    ...str(importNamespace), ...str(value), 0, labels[i],
  ]);
  const exports = [
    [...str('memory'), 2, 0],
    [...str('step'), 0, ...uint(imports.length)],
  ];
  const localDecl = [1, 8, 0x7f];
  const code = [...localDecl, ...instructions(mode), 0x0b];
  const guide = JSON.stringify({ abi: 1, build: name, window: { offset: 0, length: 16 }, ...metadata });
  return Buffer.from([
    0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    ...block(0, [...str('snowline.notice.v1'), ...Buffer.from(guide)]),
    ...block(1, array([
      type([byte], [byte]), type([byte, byte], [byte]), type([byte, byte, byte], [byte]), type([], []),
    ])),
    ...block(2, array(host)),
    ...block(3, array([[3]])),
    ...block(5, [1, 1, ...pages.flatMap(uint)]),
    ...block(7, array(exports)),
    ...extra,
    ...block(10, array([[...uint(code.length), ...code]])),
  ]);
}

export const scene = (name, frames, slots) => ({
  schema: 1, station: 'training-slope', name, frames, ...(slots ? { slots } : {}),
});

export const night = (revision, expires = 20) => ({ status: 'night', revision, expires });

export const demonstration = scene('evening-opening', [
  { tick: 1, bulletin: night(7, 12) },
  { tick: 3, radio: false },
  { tick: 5, reboot: true, ack: 'none' },
  { tick: 6 },
  { tick: 7, manual: true, ack: 'rejected' },
  { tick: 8 },
  { tick: 9, manual: false },
  { tick: 12, observe: false },
  { tick: 15, radio: true, bulletin: { status: 'open', revision: 8, expires: 40 } },
]);

// 周末工况：周五夜滑跨自然日进入周六凌晨，第二班收到周六日场初版公告。
// 本地分钟钟：第 0 天 18:00 = 1080，第 1 天 00:30 = 1470，第 1 天 08:00 = 1920。
export const weekend = {
  schema: 2,
  station: 'training-slope',
  name: 'friday-night-weekend',
  sessions: [
    { id: 'friday-night', opens: { day: 0, minute: 1080 }, closes: { day: 1, minute: 120 } },
    { id: 'saturday-day', opens: { day: 1, minute: 480 }, closes: { day: 1, minute: 1020 } },
  ],
  frames: [
    { tick: 1080, bulletin: { session: 'friday-night', revision: 7, status: 'night', expires: 1560 } },
    { tick: 1380, manual: true },
    { tick: 1470, bulletin: { session: 'saturday-day', revision: 1, status: 'open', expires: 2460 } },
    { tick: 1500, manual: false },
    { tick: 1560 },
    { tick: 1920 },
    { tick: 1921, bulletin: { session: 'saturday-day', revision: 8, status: 'open', expires: 2460 } },
    { tick: 2000 },
  ],
};

export async function writeFixtures(directory) {
  await mkdir(directory, { recursive: true });
  await Promise.all([
    writeFile(join(directory, 'retained.wasm'), firmware()),
    writeFile(join(directory, 'volatile.wasm'), firmware('volatile')),
    writeFile(join(directory, 'evening.json'), JSON.stringify(demonstration, null, 2)),
    writeFile(join(directory, 'weekend.json'), JSON.stringify(weekend, null, 2)),
  ]);
}
