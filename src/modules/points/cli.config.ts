import { loadConfig, type AppConfig } from '../../config/index.js';
import { PointsCommandError, type PointsAction } from './commands.js';

export const isPointsMutation = (action: PointsAction) =>
  ['package', 'purchase', 'checkout', 'recover', 'reconcile'].includes(action.action);

export function loadPointsCliConfig(
  env: Readonly<Record<string, string | undefined>>,
  action: PointsAction,
): AppConfig {
  let config: AppConfig;
  try {
    config = loadConfig(env);
  } catch {
    throw new PointsCommandError('POINTS_CONFIGURATION_INVALID');
  }
  if (isPointsMutation(action)) {
    if (config.nodeEnv === 'production')
      throw new PointsCommandError('POINTS_CLI_PRODUCTION_WRITES_FORBIDDEN');
    if (env.POINTS_CLI_ALLOW_WRITES !== 'true')
      throw new PointsCommandError('POINTS_CLI_WRITES_CONFIRMATION_REQUIRED');
    // No live-payments bypass or arbitrary remote DB override in this local CLI.
    if (
      !['localhost', '127.0.0.1', '[::1]', 'postgres'].includes(
        new URL(config.database.url).hostname,
      )
    )
      throw new PointsCommandError('POINTS_CLI_LOCAL_DATABASE_REQUIRED');
    if (!config.points.provider || config.points.payments?.liveMode !== false)
      throw new PointsCommandError('POINTS_CLI_SANDBOX_REQUIRED');
    if (action.action === 'checkout' && !config.points.checkoutCollectorId)
      throw new PointsCommandError('POINTS_CHECKOUT_UNAVAILABLE');
  }
  return config;
}
