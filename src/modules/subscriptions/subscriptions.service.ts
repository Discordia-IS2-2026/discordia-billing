import { createHash } from 'node:crypto';
import type { PremiumSubscription } from '../../generated/prisma/client.js';
import { ConflictError, HttpError } from '../../http/errors.js';
import {
  SubscriptionProviderError,
  type RemoteSubscription,
  type SubscriptionProvider,
} from '../../infra/payments/subscription-provider.js';
import {
  planResponse,
  subscriptionResponse,
  type StartSubscriptionInput,
  type SubscriptionHttpResult,
} from './subscriptions.dto.js';
import type { SubscriptionsRepository } from './subscriptions.repository.js';

export type SubscriptionStore = Pick<
  SubscriptionsRepository,
  'listPlans' | 'current' | 'find' | 'reserve' | 'confirm' | 'flag'
>;

export class SubscriptionsService {
  constructor(
    private readonly repository: SubscriptionStore,
    private readonly provider: SubscriptionProvider | null,
    private readonly backUrl: string | null,
  ) {}

  async listPlans() {
    return { data: (await this.repository.listPlans()).map(planResponse) };
  }

  async current(userId: string) {
    const row = await this.repository.current(userId);
    return { data: row ? subscriptionResponse(row) : null };
  }

  private verify(row: PremiumSubscription, remote: RemoteSubscription): void {
    if (
      remote.externalReference !== row.id ||
      remote.amountMinor !== row.amountMinor ||
      remote.currency !== row.currency ||
      remote.frequency !== row.frequency ||
      remote.interval !== row.interval ||
      !['pending', 'authorized'].includes(remote.status)
    )
      throw new SubscriptionProviderError('UNKNOWN');
  }

  async start(
    userId: string,
    key: string,
    input: StartSubscriptionInput,
  ): Promise<SubscriptionHttpResult> {
    if (!this.provider || !this.backUrl)
      throw new HttpError(
        503,
        'Service Unavailable',
        'PAYMENT_PROVIDER_UNAVAILABLE',
        'Premium checkout is not configured',
      );
    const hash = createHash('sha256')
      .update(JSON.stringify({ planId: input.planId, payerEmail: input.payerEmail }))
      .digest('hex');
    const reserved = await this.repository.reserve(userId, key, hash, input, this.backUrl);
    if (reserved.replay) return reserved.replay;
    const row = reserved.subscription;
    if (!row) throw new Error('Missing subscription reservation');
    if (!reserved.created) {
      if (row.status === 'FAILED')
        throw new HttpError(
          502,
          'Bad Gateway',
          'PROVIDER_REQUEST_REJECTED',
          'The provider rejected this contracting attempt. Use a new key only after correcting the issue.',
        );
      return { status: 202, body: { data: subscriptionResponse(row) } };
    }
    let remote: RemoteSubscription;
    try {
      // Exactly the transaction winner makes this call, outside database retries.
      remote = await this.provider.createPending({
        localId: row.id,
        name: row.planName,
        payerEmail: row.payerEmail,
        amountMinor: row.amountMinor,
        currency: row.currency,
        frequency: row.frequency,
        interval: row.interval,
        backUrl: row.backUrl,
      });
      this.verify(row, remote);
    } catch (error) {
      if (error instanceof SubscriptionProviderError && error.outcome === 'REJECTED') {
        await this.repository.flag(row.id, 'FAILED', 'PROVIDER_REQUEST_REJECTED');
        throw new HttpError(
          502,
          'Bad Gateway',
          'PROVIDER_REQUEST_REJECTED',
          'Mercado Pago rejected the subscription request',
        );
      }
      const uncertain = await this.repository.flag(
        row.id,
        'RECONCILIATION_REQUIRED',
        'PROVIDER_OUTCOME_UNKNOWN',
      );
      return { status: 202, body: { data: subscriptionResponse(uncertain) } };
    }
    try {
      return await this.repository.confirm(row.id, remote);
    } catch {
      // The external contract may exist even if local confirmation rolled back.
      // The durable CREATING row still fences off another external creation.
      throw new HttpError(
        503,
        'Service Unavailable',
        'SUBSCRIPTION_CONFIRMATION_PENDING',
        'The provider result requires reconciliation. Do not start another subscription.',
      );
    }
  }

  // Trusted operational command only; never associates a client-supplied ID without
  // fetching it from MP and matching the server-generated reference and terms.
  async reconcile(id: string, providerId?: string): Promise<SubscriptionHttpResult> {
    if (!this.provider)
      throw new HttpError(
        503,
        'Service Unavailable',
        'PAYMENT_PROVIDER_UNAVAILABLE',
        'Provider not configured',
      );
    const row = await this.repository.find(id);
    if (!row)
      throw new HttpError(404, 'Not Found', 'SUBSCRIPTION_NOT_FOUND', 'Subscription not found');
    if (!['CREATING', 'RECONCILIATION_REQUIRED'].includes(row.status))
      return { status: 200, body: { data: subscriptionResponse(row) } };
    let matches: RemoteSubscription[];
    try {
      const knownId = providerId ?? row.providerSubscriptionId;
      matches = knownId
        ? [await this.provider.getSubscription(knownId)]
        : await this.provider.findByExternalReference(row.id);
      if (matches.length === 1 && matches[0]) this.verify(row, matches[0]);
    } catch {
      await this.repository.flag(
        id,
        'RECONCILIATION_REQUIRED',
        'RECONCILIATION_LOOKUP_FAILED',
        true,
      );
      throw new HttpError(
        503,
        'Service Unavailable',
        'RECONCILIATION_LOOKUP_FAILED',
        'The subscription could not be verified; no new checkout was created',
      );
    }
    if (matches.length !== 1 || !matches[0]) {
      const code = matches.length
        ? 'SUBSCRIPTION_RECONCILIATION_AMBIGUOUS'
        : 'SUBSCRIPTION_RECONCILIATION_NOT_FOUND';
      await this.repository.flag(id, 'RECONCILIATION_REQUIRED', code, true);
      throw new ConflictError(
        'A unique provider subscription could not be verified; the attempt remains blocked',
        code,
      );
    }
    return this.repository.confirm(id, matches[0], true);
  }
}
