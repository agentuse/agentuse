/**
 * Records which commit dist/ was built from, for copies that run without the
 * git checkout (the Mac app bundles dist/). A build exactly on a release tag,
 * or one git can't describe, writes nothing, so releases print a plain version.
 * npm's files list leaves the stamp out.
 */
import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BUILD_STAMP_FILE, parseDescribe } from '../src/utils/build-info';

const root = join(import.meta.dir, '..');
const stamp = join(root, 'dist', BUILD_STAMP_FILE);

let described: ReturnType<typeof parseDescribe> = null;
try {
  described = parseDescribe(execFileSync('git', ['describe', '--tags', '--long', '--dirty'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
} catch {
  described = null;
}

if (described && (described.commitsSinceTag || described.dirty)) {
  writeFileSync(stamp, `${JSON.stringify(described)}\n`);
} else {
  rmSync(stamp, { force: true });
}
