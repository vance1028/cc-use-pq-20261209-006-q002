import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { block, firmware } from '../fixtures/firmware.js';
import { loadImage, MAX_IMAGE_BYTES, parseImage } from '../image/wasm.js';
import { digest } from '../lib/proof.js';

test('准入检查读取真实固件标识、端口和观察范围', () => {
  const first = firmware();
  const second = firmware('volatile', { name: 'retained' });
  const retained = parseImage(first);
  const renamed = parseImage(second);
  assert.equal(retained.digest, digest(first));
  assert.notEqual(retained.digest, renamed.digest);
  assert.equal(renamed.metadata.build, 'retained');
  assert.deepEqual(retained.metadata.window, { offset: 0, length: 16 });
  assert.deepEqual(retained.memory, { min: 1, max: 2 });
  assert.deepEqual(retained.imports, ['read', 'send', 'fetch', 'save', 'mark']);
  assert.equal(WebAssembly.validate(retained.bytes), true);
});

test('端口必须有准确来源和函数签名', () => {
  const variants = [
    firmware('retained', { importNamespace: 'other-panel' }),
    firmware('retained', { imports: ['read', 'send', 'fetch', 'outside', 'mark'] }),
  ];
  for (const bytes of variants) {
    assert.throws(() => parseImage(bytes), { code: 'IMAGE_IMPORT' });
  }
  const wrongSignature = firmware('retained', { imports: ['read', 'save', 'fetch', 'send', 'mark'] });
  const copy = Buffer.from(wrongSignature);
  const typeIndex = copy.indexOf(Buffer.from('save')) + 5;
  copy[typeIndex] = 0;
  assert.throws(() => parseImage(copy), { code: 'IMAGE_ABI' });
  const duplicate = firmware('retained', { imports: ['read', 'send', 'fetch', 'save', 'read'] });
  assert.throws(() => parseImage(duplicate), { code: 'IMAGE_IMPORT' });
});

test('入口没有任意模块启动能力且不接受外部表', () => {
  assert.throws(
    () => parseImage(firmware('retained', { extra: block(8, [5]) })),
    { code: 'IMAGE_SECTION', at: 8 },
  );
  assert.throws(
    () => parseImage(firmware('retained', { extra: block(4, [0]) })),
    { code: 'IMAGE_SECTION', at: 4 },
  );
  assert.throws(
    () => parseImage(firmware('retained', { extra: block(7, [0]) })),
    { code: 'IMAGE_SECTION', at: 7 },
  );
});

test('声明上限和观察范围在实例启动前检查', () => {
  assert.throws(() => parseImage(firmware('retained', { pages: [1, 8] })), { code: 'IMAGE_MEMORY' });
  assert.throws(() => parseImage(firmware('retained', { pages: [0, 1] })), { code: 'IMAGE_MEMORY' });
  assert.throws(
    () => parseImage(firmware('retained', { metadata: { window: { offset: 65530, length: 16 } } })),
    { code: 'IMAGE_MEMORY' },
  );
  assert.throws(
    () => parseImage(firmware('retained', { metadata: { window: { offset: 0, length: 0 } } })),
    { code: 'IMAGE_METADATA' },
  );
  assert.throws(
    () => parseImage(firmware('retained', { metadata: { abi: 2 } })),
    { code: 'IMAGE_METADATA' },
  );
});

test('截断、超长 LEB 和无效模块均有稳定错误', () => {
  const bytes = firmware();
  assert.throws(() => parseImage(bytes.subarray(0, -3)), { code: 'IMAGE_TRUNCATED' });
  const header = bytes.subarray(0, 8);
  assert.throws(
    () => parseImage(Buffer.concat([header, Buffer.from([0, 0xff, 0xff, 0xff, 0xff, 0x10])])),
    { code: 'IMAGE_LEB' },
  );
  const invalidCode = Buffer.from(bytes);
  invalidCode[invalidCode.length - 1] = 0x01;
  assert.throws(() => parseImage(invalidCode), { code: 'IMAGE_INVALID' });
  assert.throws(() => parseImage(Buffer.alloc(MAX_IMAGE_BYTES + 1)), { code: 'IMAGE_LIMIT' });
});

test('同一文件来源的字节稳定且普通文件限制不依赖扩展名', async t => {
  const root = await mkdtemp(join(tmpdir(), 'snowline-image-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, 'opaque.payload');
  const copy = join(root, 'copy.payload');
  const link = join(root, 'alias.payload');
  const oversized = join(root, 'oversized.payload');
  const bytes = firmware('volatile');
  await writeFile(target, bytes);
  await writeFile(copy, bytes);
  await writeFile(oversized, Buffer.alloc(MAX_IMAGE_BYTES + 1));
  assert.equal((await loadImage(target)).digest, (await loadImage(copy)).digest);
  assert.equal((await loadImage(target)).metadata.build, 'volatile');
  await assert.rejects(loadImage(oversized), { code: 'FILE_LIMIT' });
  if (process.platform !== 'win32') {
    await symlink(target, link);
    await assert.rejects(loadImage(link), { code: 'ELOOP' });
  }
});
