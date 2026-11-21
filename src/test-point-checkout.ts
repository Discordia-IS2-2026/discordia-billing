import { config as dotenv } from 'dotenv';
import { createDatabase } from './infra/database/prisma.js';
import { loadPointsSandboxConfig, PointsSandboxError } from './modules/points/sandbox.config.js';
import { parsePointsSandboxArgs, runPointsSandbox } from './modules/points/sandbox.command.js';
import { PointsError } from './modules/points/points.types.js';
import { paymentFailure } from './modules/points/payments.service.js';
import { PointsCommandError } from './modules/points/commands.js';
import { createPointsCommandDependencies } from './modules/points/cli.dependencies.js';

const main = async () => {
  const action = parsePointsSandboxArgs(process.argv.slice(2));
  const loaded = dotenv({
    path: process.env.POINTS_TEST_ENV_FILE ?? '.env.points-test',
    quiet: true,
  });
  if (loaded.error) throw new PointsSandboxError('POINTS_TEST_ENV_FILE_REQUIRED');
  const config = loadPointsSandboxConfig(process.env);
  const database = createDatabase(config.database);
  try {
    try {
      await database.check();
    } catch {
      throw new PointsSandboxError('POINTS_TEST_DATABASE_UNAVAILABLE_OR_UNMIGRATED');
    }
    const dependencies = createPointsCommandDependencies(
      database.client,
      config.intentTtlMinutes,
      config,
    );
    if (!dependencies.provider || !dependencies.checkouts || !dependencies.collectorId)
      throw new PointsSandboxError('POINTS_TEST_CONFIGURATION_INVALID');
    const report = await runPointsSandbox(action, {
      ...dependencies,
      provider: dependencies.provider,
      checkouts: dependencies.checkouts,
      collectorId: dependencies.collectorId,
    });
    console.log(JSON.stringify(report, null, 2));
    if (
      'data' in report &&
      report.data &&
      'lastErrorCode' in report.data &&
      !['READY', 'EXPIRED'].includes(String(report.data.status))
    )
      process.exitCode = 1;
  } finally {
    await database.close();
  }
};
void main().catch((error: unknown) => {
  const failure =
    error instanceof PointsSandboxError ||
    error instanceof PointsError ||
    error instanceof PointsCommandError
      ? { code: error.code, retryable: false }
      : paymentFailure(error);
  console.error(JSON.stringify({ operation: 'points.test', complete: false, ...failure }, null, 2));
  process.exitCode = 1;
});
