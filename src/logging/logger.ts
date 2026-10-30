import pino from 'pino';

export const createLogger = (level: string) =>
  pino({
    level,
    base: { service: 'discordia-billing' },
    redact: {
      paths: ['req.headers.authorization', 'req.headers.cookie', 'password', 'token'],
      censor: '[REDACTED]',
    },
  });
