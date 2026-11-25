import 'dotenv/config';
import { createDatabase } from './infra/database/prisma.js';
import { PointsError } from './modules/points/points.types.js';
import { PointsCommandError, parsePointsArgs } from './modules/points/commands.js';
import { loadPointsCliConfig } from './modules/points/cli.config.js';
import { createPointsCommandDependencies } from './modules/points/cli.dependencies.js';
import { runOperationalPoints } from './modules/points/cli.command.js';
import { paymentFailure } from './modules/points/payments.service.js';

const main = async () => {
  const action = parsePointsArgs(process.argv.slice(2));
  const config = loadPointsCliConfig(process.env, action);
  const database = createDatabase(config.database);
  try {
    try {
      await database.check();
    } catch {
      throw new PointsCommandError('POINTS_DATABASE_UNAVAILABLE_OR_UNMIGRATED');
    }
    const provider = config.points.provider;
    const settings = provider
      ? {
          token: provider.accessToken,
          collectorId: provider.collectorId,
          backUrl: provider.backUrl,
          timeoutMs: provider.timeoutMs,
          applicationId: config.points.payments?.applicationId ?? null,
        }
      : null;
    const dependencies = createPointsCommandDependencies(
      database.client,
      config.points.intentTtlMinutes,
      settings,
    );
    const report = await runOperationalPoints(action, dependencies, config, process.env);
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
    error instanceof PointsCommandError || error instanceof PointsError
      ? { code: error.code, retryable: false }
      : paymentFailure(error);
  console.error(JSON.stringify({ operation: 'points.cli', complete: false, ...failure }, null, 2));
  process.exitCode = 1;
});
