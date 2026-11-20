import { loadConfig } from '../../config/index.js';

export class PointsSandboxError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export function loadPointsSandboxConfig(env: Readonly<Record<string, string | undefined>>) {
  if (env.POINTS_TEST_CONFIRM_SANDBOX !== 'true')
    throw new PointsSandboxError('POINTS_TEST_CONFIRM_SANDBOX_REQUIRED');
  // Never inherit DATABASE_URL or MERCADOPAGO_ACCESS_TOKEN from Premium/.env.
  const databaseUrl = env.POINTS_TEST_DATABASE_URL;
  let address: URL;
  try {
    address = new URL(databaseUrl ?? '');
  } catch {
    throw new PointsSandboxError('POINTS_TEST_DATABASE_URL_REQUIRED');
  }
  if (!/^\/[a-zA-Z0-9_]*points_test$/.test(address.pathname))
    throw new PointsSandboxError('POINTS_TEST_DEDICATED_DATABASE_REQUIRED');
  try {
    const config = loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: databaseUrl,
      MERCADOPAGO_ACCESS_TOKEN: env.POINTS_TEST_ACCESS_TOKEN,
      MERCADOPAGO_BACK_URL: env.POINTS_TEST_BACK_URL,
      MERCADOPAGO_TIMEOUT_MS: env.POINTS_TEST_TIMEOUT_MS,
      POINTS_INTENT_TTL_MINUTES: env.POINTS_TEST_INTENT_TTL_MINUTES,
      POINTS_CHECKOUT_ENABLED: 'true',
      POINTS_MERCADOPAGO_COLLECTOR_ID: env.POINTS_TEST_COLLECTOR_ID,
      LOG_LEVEL: 'silent',
    });
    if (!config.mercadoPago || !config.points.checkoutCollectorId) throw new Error();
    return {
      database: config.database,
      token: config.mercadoPago.accessToken,
      backUrl: config.mercadoPago.backUrl,
      timeoutMs: config.mercadoPago.timeoutMs,
      collectorId: config.points.checkoutCollectorId,
      intentTtlMinutes: config.points.intentTtlMinutes,
    };
  } catch {
    throw new PointsSandboxError('POINTS_TEST_CONFIGURATION_INVALID');
  }
}
