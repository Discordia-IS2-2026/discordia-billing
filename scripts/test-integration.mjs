import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import process from 'node:process';
import console from 'node:console';
import { fileURLToPath, URL } from 'node:url';
import { resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';

// Never use DATABASE_URL/.env for integration tests. This runner owns its only target.
const root = fileURLToPath(new URL('../', import.meta.url));
const name = `discordia-billing-test-${randomUUID()}`;
const env = { ...process.env, POSTGRES_PASSWORD: randomBytes(24).toString('hex') };
let created = false;
let interrupted = false;
let child;
const docker = (args) =>
  execFileSync('docker', args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const onSignal = () => {
  interrupted = true;
  child?.kill('SIGTERM');
  process.exitCode = 1;
};
process.once('SIGINT', onSignal);
process.once('SIGTERM', onSignal);

try {
  docker(['info', '--format', '{{.ServerVersion}}']);
  docker([
    'run',
    '--detach',
    '--rm',
    '--name',
    name,
    '--label',
    'discordia.billing.integration=true',
    '--publish',
    '127.0.0.1::5432',
    '--tmpfs',
    '/var/lib/postgresql/data:rw',
    '--env',
    'POSTGRES_PASSWORD',
    '--env',
    'POSTGRES_USER=billing_test',
    '--env',
    'POSTGRES_DB=billing_integration',
    'postgres:16-alpine',
  ]);
  created = true;
  let ready = false;
  for (let attempt = 0; attempt < 120 && !interrupted; attempt++) {
    try {
      docker([
        'exec',
        name,
        'pg_isready',
        '-h',
        '127.0.0.1',
        '-U',
        'billing_test',
        '-d',
        'billing_integration',
      ]);
      ready = true;
      break;
    } catch {
      await setTimeout(250);
    }
  }
  if (!ready || interrupted) throw new Error('Temporary PostgreSQL did not become ready');
  const endpoint = docker(['port', name, '5432/tcp']);
  const port = /^127\.0\.0\.1:(\d+)$/.exec(endpoint)?.[1];
  if (!port) throw new Error('Could not resolve the isolated PostgreSQL port');
  const url = `postgresql://billing_test:${env.POSTGRES_PASSWORD}@127.0.0.1:${port}/billing_integration`;
  console.log(
    'Running Billing integration tests against a fresh temporary PostgreSQL 16 instance.',
  );
  const coverage = process.argv.includes('--coverage')
    ? [
        '--experimental-test-coverage',
        '--test-coverage-include=src/**/*.ts',
        '--test-coverage-exclude=src/generated/**',
      ]
    : [];
  const args = [
    '--import',
    'tsx',
    '--test',
    ...coverage,
    resolve(root, 'test/integration/postgres.test.ts'),
  ];
  const code = await new Promise((resolveCode, reject) => {
    child = spawn(process.execPath, args, {
      cwd: root,
      stdio: 'inherit',
      env: {
        ...process.env,
        NODE_ENV: 'test',
        DATABASE_URL: url,
        BILLING_TEST_DATABASE_URL: url,
        BILLING_ISOLATED_POSTGRES: '1',
      },
    });
    child.once('error', reject);
    child.once('exit', (exitCode) => resolveCode(exitCode ?? 1));
  });
  process.exitCode = code;
} catch {
  // Do not dump command errors: inherited environment may contain credentials.
  console.error(
    'Billing integration failed. Ensure Docker is available; no existing database is used.',
  );
  process.exitCode = 1;
} finally {
  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);
  if (created) {
    try {
      // Exact generated name only. No compose down, volume removal or broad cleanup.
      docker(['rm', '--force', name]);
      console.log('Removed the temporary Billing PostgreSQL container (data was in tmpfs).');
    } catch {
      console.error(`Could not remove temporary test container ${name}. Remove it manually.`);
      process.exitCode = 1;
    }
  }
}
