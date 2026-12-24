// Points git at the repository's hooks (.githooks, D-333). Run by `pnpm install` ("prepare").
// Silent no-op outside a git checkout (Docker image builds, tarballs).
import { execFileSync } from 'node:child_process';

try {
  execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { stdio: 'ignore' });
  execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { stdio: 'ignore' });
} catch {
  // Not a git checkout, or git is not installed: nothing to install.
}
