export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production';
  host: string;
  port: number;
  logLevel: string;
  database: { url: string; timeoutMs: number };
  shutdownTimeoutMs: number;
  rabbitmq: { url: string | null; exchange: string };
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
  };
};
