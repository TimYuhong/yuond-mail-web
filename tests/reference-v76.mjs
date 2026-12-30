// Explicit, offline test-only checkout. Never installs packages or runs any
// archived code. A missing history must not fall back to main or the network.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const base = '81f8040a85e8633a63f3ceac5bcffec0416c5393';
const root = fileURLToPath(new URL('../', import.meta.url));
const dest = join(root, 'tests', '.v76-reference');
if (existsSync(dest)) {
  if (readFileSync(join(dest, '.version'), 'utf8') !== base) throw Error('Unexpected test reference');
} else {
  const temp = mkdtempSync(dest + '-');
  try {
    const archive = execFileSync('git', ['archive', '--format=tar', base, '--',
      'mail-stack/uapi-mail-viewer', 'mail-stack/maddy', 'mail-stack/nginx'], {
      cwd: root, maxBuffer: 16 << 20,
    });
    execFileSync('tar', ['-xf', '-', '-C', temp], { input: archive });
    writeFileSync(join(temp, '.version'), base);
    renameSync(temp, dest);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
console.log('V7.6 test reference', base);
