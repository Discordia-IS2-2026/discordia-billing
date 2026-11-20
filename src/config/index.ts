export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production';
  host: string;
  port: number;
  logLevel: string;
  database: { url: string; timeoutMs: number };
  shutdownTimeoutMs: number;
  rabbitmq: { url: string | null; exchange: string };
  mercadoPago: { accessToken: string; backUrl: string; timeoutMs: number } | null;
  points: { intentTtlMinutes: number; checkoutCollectorId: string | null };
  premium: {
    collectorId: string;
    liveMode: boolean;
    publicPort: number;
    authentication: { mode: 'webhook' | 'ipn'; secret: string };
  } | null;
}

type Env = Readonly<Record<string, string | undefined>>;

const integer = (env: Env, name: string, fallback: number, max: number): number => {
  const raw = env[name];
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a positive integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > max)
    throw new Error(`${name} must be between 1 and ${max}`);
  return value;
};

const connectionUrl = (raw: string | undefined, name: string, protocols: string[]): string => {
  try {
    if (!raw) throw new Error();
    const url = new URL(raw);
    if (!protocols.includes(url.protocol) || !url.hostname) throw new Error();
    return raw;
  } catch {
    // Never include the supplied value: connection strings may contain secrets.
    throw new Error(`${name} must be a valid ${protocols.join('/')} URL`);
  }
};

export const loadConfig = (env: Env): AppConfig => {
  const nodeEnv = env.NODE_ENV ?? 'development';
  if (nodeEnv !== 'development' && nodeEnv !== 'test' && nodeEnv !== 'production')
    throw new Error('NODE_ENV must be development, test or production');
  const logLevel = env.LOG_LEVEL ?? 'info';
  if (!['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'].includes(logLevel))
    throw new Error('LOG_LEVEL is invalid');
  const host = env.HOST ?? '0.0.0.0';
  if (!host.trim()) throw new Error('HOST must not be empty');
  const exchange = env.RABBITMQ_BILLING_EXCHANGE ?? 'discordia.billing';
  if (!exchange.trim()) throw new Error('RABBITMQ_BILLING_EXCHANGE must not be empty');
  let mercadoPago: AppConfig['mercadoPago'] = null;
  if (env.MERCADOPAGO_ACCESS_TOKEN || env.MERCADOPAGO_BACK_URL) {
    const token = env.MERCADOPAGO_ACCESS_TOKEN;
    if (!token || /\s/.test(token)) throw new Error('MERCADOPAGO_ACCESS_TOKEN must be configured');
    const backUrl = connectionUrl(env.MERCADOPAGO_BACK_URL, 'MERCADOPAGO_BACK_URL', ['https:']);
    const parsed = new URL(backUrl);
    if (parsed.username || parsed.password || backUrl.length > 2048)
      throw new Error('MERCADOPAGO_BACK_URL is invalid');
    mercadoPago = {
      accessToken: token,
      backUrl,
      timeoutMs: integer(env, 'MERCADOPAGO_TIMEOUT_MS', 10000, 30000),
    };
  }
  let premium: AppConfig['premium'] = null;
  if (env.POINTS_CHECKOUT_ENABLED && !['true', 'false'].includes(env.POINTS_CHECKOUT_ENABLED))
    throw new Error('POINTS_CHECKOUT_ENABLED must be true or false');
  const checkoutEnabled = env.POINTS_CHECKOUT_ENABLED === 'true';
  const pointsCollector = env.POINTS_MERCADOPAGO_COLLECTOR_ID ?? env.MERCADOPAGO_COLLECTOR_ID;
  if (checkoutEnabled && (!mercadoPago || !/^\d{1,30}$/.test(pointsCollector ?? '')))
    throw new Error('Points checkout requires Mercado Pago and a valid seller collector ID');
  if (
    env.MERCADOPAGO_NOTIFICATIONS_MODE ||
    env.MERCADOPAGO_COLLECTOR_ID ||
    env.MERCADOPAGO_NOTIFICATIONS_SECRET
  ) {
    const mode = env.MERCADOPAGO_NOTIFICATIONS_MODE;
    const secret = env.MERCADOPAGO_NOTIFICATIONS_SECRET;
    if (
      !mercadoPago ||
      !['webhook', 'ipn'].includes(mode ?? '') ||
      !secret ||
      secret.length < 32 ||
      /\s/.test(secret)
    )
      throw new Error(
        'Premium notifications require Mercado Pago, an explicit webhook/ipn mode and a secret of at least 32 characters',
      );
    if (
      !/^\d{1,30}$/.test(env.MERCADOPAGO_COLLECTOR_ID ?? '') ||
      !['true', 'false'].includes(env.MERCADOPAGO_LIVE_MODE ?? '')
    )
      throw new Error(
        'MERCADOPAGO_COLLECTOR_ID and MERCADOPAGO_LIVE_MODE must be configured explicitly',
      );
    premium = {
      collectorId: env.MERCADOPAGO_COLLECTOR_ID!,
      liveMode: env.MERCADOPAGO_LIVE_MODE === 'true',
      publicPort: integer(env, 'NOTIFICATIONS_PORT', 4061, 65535),
      authentication: { mode: mode as 'webhook' | 'ipn', secret },
    };
  }
  return {
    nodeEnv,
    host,
    port: integer(env, 'PORT', 4060, 65535),
    logLevel,
    database: {
      url: connectionUrl(env.DATABASE_URL, 'DATABASE_URL', ['postgres:', 'postgresql:']),
      timeoutMs: integer(env, 'DATABASE_TIMEOUT_MS', 3000, 60000),
    },
    shutdownTimeoutMs: integer(env, 'SHUTDOWN_TIMEOUT_MS', 10000, 120000),
    rabbitmq: {
      url: env.RABBITMQ_URL
        ? connectionUrl(env.RABBITMQ_URL, 'RABBITMQ_URL', ['amqp:', 'amqps:'])
        : null,
      exchange,
    },
    mercadoPago,
    points: {
      intentTtlMinutes: integer(env, 'POINTS_INTENT_TTL_MINUTES', 30, 120),
      checkoutCollectorId: checkoutEnabled ? pointsCollector! : null,
    },
    premium,
  };
};
