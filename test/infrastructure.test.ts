import assert from 'node:assert/strict';
import test from 'node:test';
import type { Prisma } from '../src/generated/prisma/client.js';
import { OutboxRepository } from '../src/modules/outbox/outbox.repository.js';
import { IdempotencyRepository } from '../src/modules/idempotency/idempotency.repository.js';
import { ConflictError } from '../src/http/errors.js';
import { bootstrap } from '../src/bootstrap.js';
import { loadConfig } from '../src/config/index.js';
import { createLogger } from '../src/logging/logger.js';

test('outbox enqueue uses the supplied transaction and stable event ID', async () => {
  const calls: unknown[] = [];
  const event = {
    eventId: '018f2fe6-2740-4eee-8010-1974cacdaaaa',
    type: 'test.changed',
    aggregateId: '018f2fe6-2740-4eee-8010-1974cacdaaaa',
    aggregateType: 'test',
    aggregateVersion: 1n,
    occurredAt: new Date(),
    payload: { test: true },
  };
  const tx = {
    outboxEvent: {
      create: async (input: unknown) => {
        calls.push(input);
        return {};
      },
    },
  } as unknown as Pick<Prisma.TransactionClient, 'outboxEvent'>;
  await new OutboxRepository(tx).enqueue(event);
  assert.deepEqual(calls, [
    {
      data: {
        id: event.eventId,
        type: event.type,
        aggregateId: event.aggregateId,
        aggregateType: event.aggregateType,
        aggregateVersion: 1n,
        occurredAt: event.occurredAt,
        payload: event.payload,
      },
    },
  ]);
});

test('idempotency lookup replays the stored response and rejects mismatched hashes', async () => {
  const scope = { actorId: 'actor', operation: 'test', key: 'key' };
  const stored = { requestHash: 'a'.repeat(64), responseStatus: 201, responseBody: { id: 'test' } };
  const tx = {
    idempotencyRecord: {
      findUnique: async (input: unknown) => {
        assert.deepEqual(input, { where: { actorId_operation_key: scope } });
        return stored;
      },
    },
  } as unknown as Pick<Prisma.TransactionClient, 'idempotencyRecord'>;
  const repo = new IdempotencyRepository(tx);
  assert.equal(await repo.find(scope, stored.requestHash), stored);
  await assert.rejects(
    repo.find(scope, 'b'.repeat(64)),
    (error: unknown) => error instanceof ConflictError && error.code === 'IDEMPOTENCY_KEY_REUSED',
  );
});

test('bootstrap accepts injected resources and shuts them down exactly once', async () => {
  let closes = 0;
  const runtime = bootstrap(loadConfig({ DATABASE_URL: 'postgresql://localhost/test' }), {
    logger: createLogger('silent'),
    database: {
      check: async () => undefined,
      close: async () => {
        closes++;
      },
    },
  });
  assert.equal(runtime.server.listening, false);
  await Promise.all([runtime.stop(), runtime.stop()]);
  assert.equal(closes, 1);
});
