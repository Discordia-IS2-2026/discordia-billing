import type { Prisma } from '../../generated/prisma/client.js';
import type { DomainEvent } from './domain-event.js';

// The caller supplies the SAME transaction used for domain writes.
export class OutboxRepository {
  constructor(private readonly tx: Pick<Prisma.TransactionClient, 'outboxEvent'>) {}

  enqueue(event: DomainEvent) {
    return this.tx.outboxEvent.create({
      data: {
        id: event.eventId,
        type: event.type,
        aggregateType: event.aggregateType,
        aggregateId: event.aggregateId,
        aggregateVersion: event.aggregateVersion,
        occurredAt: event.occurredAt,
        payload: event.payload,
      },
    });
  }
}
