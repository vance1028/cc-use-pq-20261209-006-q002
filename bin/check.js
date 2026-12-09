import { spawnSync } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

async function verify(dir) {
  let count = 0;
  for (const file of await readdir(dir, { withFileTypes: true })) {
    const name = join(dir, file.name);
    if (file.isDirectory()) {
      count += await verify(name);
    } else if (name.endsWith('.js')) {
      const checked = spawnSync(process.execPath, ['--check', name], { stdio: 'inherit' });
      if (checked.error) throw checked.error;
      if (checked.status !== 0) process.exit(checked.status ?? 1);
      count += 1;
    }
  }
  return count;
}

let checked = 0;
for (const folder of ['bin', 'lib', 'image', 'bench', 'inspection', 'fixtures', 'tests']) {
  checked += await verify(folder);
}
process.stdout.write('已核对 ' + checked + ' 个 JavaScript 文件的语法。\n');
