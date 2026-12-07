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
      MERCADOPAGO_POINTS_ACCESS_TOKEN: env.POINTS_TEST_ACCESS_TOKEN,
      MERCADOPAGO_POINTS_BACK_URL: env.POINTS_TEST_BACK_URL,
      MERCADOPAGO_POINTS_TIMEOUT_MS: env.POINTS_TEST_TIMEOUT_MS,
      POINTS_INTENT_TTL_MINUTES: env.POINTS_TEST_INTENT_TTL_MINUTES,
      POINTS_CHECKOUT_ENABLED: 'true',
      MERCADOPAGO_POINTS_COLLECTOR_ID: env.POINTS_TEST_COLLECTOR_ID,
      LOG_LEVEL: 'silent',
    });
    if (!config.points.provider || !config.points.checkoutCollectorId) throw new Error();
    return {
      database: config.database,
      token: config.points.provider.accessToken,
      backUrl: config.points.provider.backUrl,
      timeoutMs: config.points.provider.timeoutMs,
      collectorId: config.points.checkoutCollectorId,
      intentTtlMinutes: config.points.intentTtlMinutes,
      applicationId: /^\d{1,30}$/.test(env.POINTS_TEST_APPLICATION_ID ?? '')
        ? env.POINTS_TEST_APPLICATION_ID!
        : null,
    };
  } catch {
    throw new PointsSandboxError('POINTS_TEST_CONFIGURATION_INVALID');
  }
}
