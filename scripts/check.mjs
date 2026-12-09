import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

for (const dir of ['src', 'src/approval-ui', 'adapters', 'scripts', 'test']) {
  for (const name of readdirSync(dir).filter(n => /\.(mjs|js)$/.test(n))) {
    const result = spawnSync(process.execPath, ['--check', join(dir, name)], { stdio: 'inherit' });
    if (result.status !== 0) process.exit(result.status || 1);
  }
}
