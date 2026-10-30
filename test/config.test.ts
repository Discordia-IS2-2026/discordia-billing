import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig } from '../src/config/index.js';

const env = { DATABASE_URL: 'postgresql://billing:secret@localhost:5432/billing_test' };

test('loads defaults without requiring a payment provider or broker', () => {
  const config = loadConfig(env);
  assert.equal(config.port, 4060);
  assert.equal(config.nodeEnv, 'development');
  assert.equal(config.rabbitmq.url, null);
  assert.equal(config.rabbitmq.exchange, 'discordia.billing');
});

test('validates environment strictly without including secrets in errors', () => {
  for (const overrides of [
    { DATABASE_URL: undefined },
    { DATABASE_URL: 'https://billing:secret@example.com' },
    { PORT: '4060abc' },
    { PORT: '65536' },
    { PORT: '0' },
    { DATABASE_TIMEOUT_MS: '-1' },
    { SHUTDOWN_TIMEOUT_MS: '' },
    { NODE_ENV: 'invalid' },
    { LOG_LEVEL: 'invalid' },
    { RABBITMQ_URL: 'https://user:secret@localhost' },
    { HOST: '' },
  ]) {
    assert.throws(
      () => loadConfig({ ...env, ...overrides }),
      (error: unknown) => error instanceof Error && !error.message.includes('secret'),
    );
  }
});
