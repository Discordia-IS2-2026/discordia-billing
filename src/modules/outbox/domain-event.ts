import type { Prisma } from '../../generated/prisma/client.js';

// Existing Discordia envelope, with aggregate metadata for versioned projections.
export interface DomainEvent {
  eventId: string;
  type: string;
  occurredAt: Date;
  aggregateType: string;
  aggregateId: string;
  aggregateVersion: bigint;
  payload: Prisma.InputJsonObject;
}

// Future publisher must serialize bigint versions as decimal strings for JSON.
export interface OutboxPublisher {
  publish(event: DomainEvent): Promise<void>;
}
