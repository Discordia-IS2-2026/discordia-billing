import type { AppConfig } from '../../config/index.js';
import { isPointsMutation, loadPointsCliConfig } from './cli.config.js';
import {
  PointsCommandError,
  runPointsCommand,
  type PointsAction,
  type PointsCommandDependencies,
} from './commands.js';

export async function runOperationalPoints(
  action: PointsAction,
  dependencies: PointsCommandDependencies,
  config: AppConfig,
  env: Readonly<Record<string, string | undefined>>,
) {
  // Preflight precedes both local changes and calls to Mercado Pago.
  const checked = loadPointsCliConfig(env, action);
  if (checked.database.url !== config.database.url)
    throw new PointsCommandError('POINTS_CLI_DATABASE_MISMATCH');
  if (isPointsMutation(action)) {
    if (!dependencies.provider) throw new PointsCommandError('POINTS_PROVIDER_REQUIRED');
    await dependencies.provider.verifyTestSeller();
  }
  return runPointsCommand(action, dependencies);
}
