import assert from 'node:assert/strict';
import test from 'node:test';
import { bootstrap } from '../src/bootstrap.js';
import { loadConfig } from '../src/config/index.js';
import { createLogger } from '../src/logging/logger.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';

test('startup checks migrated schema and waits for catalog seed before listening', async () => {
  const events: string[] = [];
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const pending = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const runtime = bootstrap(
    {
      ...loadConfig({ DATABASE_URL: 'postgresql://localhost/unused' }),
      host: '127.0.0.1',
      port: 0,
    },
    {
      logger: createLogger('silent'),
      database: {
        check: async () => {
          events.push('schema');
        },
        close: async () => undefined,
        client: {
          pointPackage: {
            createMany: async () => {
              events.push('seed');
              entered();
              await gate;
              return { count: 4 };
            },
            findMany: async () => [],
          },
        } as unknown as PrismaClient,
      },
    },
  );
  const starting = runtime.start();
  try {
    await pending;
    assert.deepEqual(events, ['schema', 'seed']);
    assert.equal(runtime.server.listening, false);
    release();
    await starting;
    assert.equal(runtime.server.listening, true);
  } finally {
    release();
    await starting;
    await runtime.stop();
  }
});

test('catalog seed failure prevents HTTP startup and closes its database', async () => {
  let closed = 0;
  const runtime = bootstrap(
    {
      ...loadConfig({ DATABASE_URL: 'postgresql://localhost/unused' }),
      host: '127.0.0.1',
      port: 0,
    },
    {
      logger: createLogger('silent'),
      database: {
        check: async () => undefined,
        close: async () => {
          closed++;
        },
        client: {
          pointPackage: {
            createMany: async () => {
              throw new Error('seed failed');
            },
          },
        } as unknown as PrismaClient,
      },
    },
  );
  await assert.rejects(runtime.start(), /seed failed/);
  assert.equal(runtime.server.listening, false);
  assert.equal(closed, 1);
});
