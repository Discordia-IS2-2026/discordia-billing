import {
  SubscriptionProviderError,
  type RemoteSubscription,
  type SubscriptionProvider,
  type SubscriptionTerms,
} from './subscription-provider.js';

const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new SubscriptionProviderError('UNKNOWN');
  return value as Record<string, unknown>;
};

const identifier = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9-]{1,128}$/.test(value))
    throw new SubscriptionProviderError('UNKNOWN');
  return value;
};

const minorUnits = (value: unknown): bigint => {
  if (typeof value !== 'number' && typeof value !== 'string')
    throw new SubscriptionProviderError('UNKNOWN');
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(value));
  if (!match?.[1]) throw new SubscriptionProviderError('UNKNOWN');
  return BigInt(match[1]) * 100n + BigInt((match[2] ?? '').padEnd(2, '0'));
};

const parse = (raw: unknown): RemoteSubscription => {
  const value = object(raw);
  const recurring = object(value.auto_recurring);
  const id = identifier(value.id);
  if (
    value.preapproval_plan_id ||
    typeof value.external_reference !== 'string' ||
    !['pending', 'authorized', 'paused', 'cancelled'].includes(String(value.status)) ||
    typeof value.init_point !== 'string' ||
    value.init_point.length > 2048 ||
    typeof recurring.currency_id !== 'string' ||
    !/^[A-Z]{3}$/.test(recurring.currency_id) ||
    !Number.isInteger(recurring.frequency) ||
    Number(recurring.frequency) < 1 ||
    !['months', 'days'].includes(String(recurring.frequency_type))
  )
    throw new SubscriptionProviderError('UNKNOWN');
  let url: URL;
  try {
    url = new URL(value.init_point);
  } catch {
    throw new SubscriptionProviderError('UNKNOWN');
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    !['www.mercadopago.com.ar', 'mercadopago.com.ar'].includes(url.hostname) ||
    url.pathname !== '/subscriptions/checkout' ||
    url.searchParams.getAll('preapproval_id').length !== 1 ||
    url.searchParams.get('preapproval_id') !== id ||
    url.searchParams.has('preapproval_plan_id')
  )
    throw new SubscriptionProviderError('UNKNOWN');
  return {
    id,
    externalReference: value.external_reference,
    status: value.status as RemoteSubscription['status'],
    checkoutUrl: value.init_point,
    amountMinor: minorUnits(recurring.transaction_amount),
    currency: recurring.currency_id,
    frequency: Number(recurring.frequency),
    interval: recurring.frequency_type === 'months' ? 'MONTHS' : 'DAYS',
  };
};

export class MercadoPagoProvider implements SubscriptionProvider {
  constructor(
    private readonly accessToken: string,
    private readonly timeoutMs = 10000,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  private async request(path: string, body?: unknown): Promise<unknown> {
    try {
      const response = await this.fetcher(`https://api.mercadopago.com${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          Authorization: `Bearer ${this.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        // Only explicit validation/auth rejections allow a future NEW attempt.
        // Do not parse/log provider error bodies (they may contain payer information).
        await response.body?.cancel();
        throw new SubscriptionProviderError(
          [400, 401, 403, 404, 422].includes(response.status) ? 'REJECTED' : 'UNKNOWN',
        );
      }
      return await response.json();
    } catch (error) {
      if (error instanceof SubscriptionProviderError) throw error;
      throw new SubscriptionProviderError('UNKNOWN');
    }
  }

  async createPending(input: SubscriptionTerms): Promise<RemoteSubscription> {
    if (input.amountMinor <= 0n || input.amountMinor > BigInt(Number.MAX_SAFE_INTEGER))
      throw new SubscriptionProviderError('REJECTED');
    const amount = Number(input.amountMinor) / 100;
    try {
      if (minorUnits(amount) !== input.amountMinor) throw new Error();
    } catch {
      throw new SubscriptionProviderError('REJECTED');
    }
    // No plan ID, card token or card data. Never automatically retry this POST:
    // /preapproval does not document a reliable X-Idempotency-Key contract.
    return parse(
      await this.request('/preapproval', {
        reason: input.name,
        external_reference: input.localId,
        payer_email: input.payerEmail,
        auto_recurring: {
          frequency: input.frequency,
          frequency_type: input.interval.toLowerCase(),
          transaction_amount: amount,
          currency_id: input.currency,
        },
        back_url: input.backUrl,
        status: 'pending',
      }),
    );
  }

  async getSubscription(id: string): Promise<RemoteSubscription> {
    const result = parse(await this.request(`/preapproval/${encodeURIComponent(identifier(id))}`));
    if (result.id !== id) throw new SubscriptionProviderError('UNKNOWN');
    return result;
  }

  async findByExternalReference(reference: string): Promise<RemoteSubscription[]> {
    // q is a documented free-search parameter, not a guaranteed exact-reference index.
    // A negative or incomplete search never authorizes another create.
    const page = object(
      await this.request(`/preapproval/search?q=${encodeURIComponent(reference)}`),
    );
    const paging = object(page.paging);
    if (
      !Array.isArray(page.results) ||
      !Number.isInteger(paging.total) ||
      Number(paging.total) !== page.results.length
    )
      throw new SubscriptionProviderError('UNKNOWN');
    const matches = page.results.map(object).filter((row) => row.external_reference === reference);
    return Promise.all(matches.map((row) => this.getSubscription(identifier(row.id))));
  }
}
