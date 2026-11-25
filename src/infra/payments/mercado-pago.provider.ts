import {
  SubscriptionProviderError,
  type RemoteSubscription,
  type SubscriptionProvider,
  type SubscriptionTerms,
} from './subscription-provider.js';
import { retryAfterMilliseconds, type ProviderThrottle } from './provider-cooldown.js';

export const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new SubscriptionProviderError('UNKNOWN', 'MP_INVALID_RESPONSE', false);
  return value as Record<string, unknown>;
};

export const identifier = (value: unknown): string => {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value !== 'string' || !/^[a-zA-Z0-9-]{1,128}$/.test(value))
    throw new SubscriptionProviderError('UNKNOWN', 'MP_INVALID_RESPONSE', false);
  return value;
};

export const minorUnits = (value: unknown): bigint => {
  if (typeof value !== 'number' && typeof value !== 'string')
    throw new SubscriptionProviderError('UNKNOWN', 'MP_INVALID_RESPONSE', false);
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(value));
  if (!match?.[1]) throw new SubscriptionProviderError('UNKNOWN', 'MP_INVALID_RESPONSE', false);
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
    private readonly throttle?: ProviderThrottle,
  ) {}

  protected async request(
    path: string,
    body?: unknown,
    method = body === undefined ? 'GET' : 'POST',
    headers: Readonly<Record<string, string>> = {},
  ): Promise<unknown> {
    try {
      let remaining: number | undefined;
      try {
        remaining = await this.throttle?.remaining();
      } catch {
        throw new SubscriptionProviderError(
          'UNKNOWN',
          'PROVIDER_COOLDOWN_UNAVAILABLE',
          true,
          undefined,
          60000,
          { stage: 'provider_cooldown', field: 'storage', condition: 'unavailable' },
        );
      }
      if (remaining && remaining > 0)
        throw new SubscriptionProviderError('UNKNOWN', 'MP_RATE_LIMITED', true, 429, remaining, {
          stage: 'provider_cooldown',
          field: 'application',
          condition: 'cooldown_active',
        });
      const response = await this.fetcher(`https://api.mercadopago.com${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.accessToken}`,
          'Content-Type': 'application/json',
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        // Only explicit validation/auth rejections allow a future NEW attempt.
        // Do not parse/log provider error bodies (they may contain payer information).
        await response.body?.cancel();
        const status = response.status;
        const retryAfterMs =
          status === 429 ? retryAfterMilliseconds(response.headers.get('retry-after')) : undefined;
        if (retryAfterMs !== undefined) {
          try {
            await this.throttle?.defer(retryAfterMs);
          } catch {
            throw new SubscriptionProviderError(
              'UNKNOWN',
              'PROVIDER_COOLDOWN_UNAVAILABLE',
              true,
              status,
              retryAfterMs,
              { stage: 'provider_cooldown', field: 'storage', condition: 'unavailable' },
            );
          }
        }
        const retryable = status === 408 || status === 429 || status >= 500;
        const code =
          status === 429
            ? 'MP_RATE_LIMITED'
            : status === 408
              ? 'MP_TIMEOUT'
              : status >= 500
                ? 'MP_UNAVAILABLE'
                : [400, 422].includes(status)
                  ? 'MP_INVALID_REQUEST'
                  : [401, 403].includes(status)
                    ? 'MP_AUTHORIZATION_FAILED'
                    : status === 404
                      ? 'MP_RESOURCE_NOT_FOUND'
                      : 'MP_REQUEST_REJECTED';
        throw new SubscriptionProviderError(
          // A permanent read failure does not prove a POST had no external
          // effect. Keep stage 1's conservative fence for ambiguous responses.
          [400, 401, 403, 404, 422].includes(status) ? 'REJECTED' : 'UNKNOWN',
          code,
          retryable,
          status,
          retryAfterMs,
          status === 429
            ? {
                stage: 'provider_http',
                field: path
                  .split('?')[0]!
                  .replace(
                    /\/(preapproval|authorized_payments|payments|orders)\/(?!search$)[^/]+$/,
                    '/$1/:id',
                  ),
                condition: 'rate_limited',
              }
            : undefined,
        );
      }
      return await response.json();
    } catch (error) {
      if (error instanceof SubscriptionProviderError) throw error;
      if (error instanceof SyntaxError)
        throw new SubscriptionProviderError('UNKNOWN', 'MP_INVALID_RESPONSE', false);
      const timeout = error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name);
      throw new SubscriptionProviderError(
        'UNKNOWN',
        timeout ? 'MP_TIMEOUT' : 'MP_NETWORK_ERROR',
        true,
      );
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
