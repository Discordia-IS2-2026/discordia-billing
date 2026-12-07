import { spawn } from 'node:child_process';
import console from 'node:console';
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';

// c8 owns the raw coverage directory and passes NODE_V8_COVERAGE to both suites.
// Run integration through its isolated runner, never through a caller-provided DB URL.
const root = fileURLToPath(new URL('../', import.meta.url));
const unitTests = readdirSync(resolve(root, 'test'))
  .filter((file) => file.endsWith('.test.ts'))
  .sort()
  .map((file) => resolve(root, 'test', file));
let child;
let interrupted = false;
const onInterrupt = () => {
  interrupted = true;
  process.exitCode = 1;
  child?.kill('SIGTERM');
};
process.once('SIGINT', onInterrupt);
process.once('SIGTERM', onInterrupt);

try {
  if (!unitTests.length) throw new Error('No unit tests found');
  for (const args of [
    ['--import', 'tsx', '--test', ...unitTests],
    [resolve(root, 'scripts/test-integration.mjs')],
  ]) {
    if (interrupted) break;
    const code = await new Promise((resolveCode, reject) => {
      child = spawn(process.execPath, args, { cwd: root, env: process.env, stdio: 'inherit' });
      child.once('error', reject);
      child.once('exit', (exitCode) => resolveCode(exitCode ?? 1));
    });
    if (code !== 0) {
      process.exitCode = code;
      break;
    }
  }
} catch {
  console.error('Billing coverage collection failed; both test suites must pass.');
  process.exitCode = 1;
} finally {
  process.off('SIGINT', onInterrupt);
  process.off('SIGTERM', onInterrupt);
}
