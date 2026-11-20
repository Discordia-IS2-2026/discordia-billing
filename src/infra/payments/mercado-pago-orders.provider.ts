import { MercadoPagoProvider, identifier, minorUnits, object } from './mercado-pago.provider.js';
import { SubscriptionProviderError } from './subscription-provider.js';
import type {
  PointCheckoutProvider,
  PointOrderTerms,
  RemotePointOrder,
} from './point-checkout-provider.js';

const invalid = (): never => {
  throw new SubscriptionProviderError('UNKNOWN', 'MP_INVALID_ORDER_RESPONSE', false);
};

export function orderCheckoutUrl(raw: unknown, id: string): string {
  if (typeof raw !== 'string' || raw.length > 2048) return invalid();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return invalid();
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    !['www.mercadopago.com.ar', 'mercadopago.com.ar'].includes(url.hostname) ||
    url.pathname !== '/checkout/v1/redirect' ||
    url.searchParams.getAll('order_id').length !== 1 ||
    url.searchParams.get('order_id') !== id
  )
    return invalid();
  return raw;
}

export const orderDuration = (raw: unknown): number => {
  if (typeof raw !== 'string') return invalid();
  const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(raw);
  if (!match) return invalid();
  const seconds =
    Number(match[1] ?? 0) * 86400 +
    Number(match[2] ?? 0) * 3600 +
    Number(match[3] ?? 0) * 60 +
    Number(match[4] ?? 0);
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : invalid();
};

const parseOrder = (raw: unknown): RemotePointOrder => {
  const row = object(raw);
  const id = identifier(row.id);
  const config = object(row.config);
  const methods = object(config.payment_method);
  const createdAt =
    typeof row.created_date === 'string' ? new Date(row.created_date) : new Date(NaN);
  if (
    row.type !== 'online' ||
    row.processing_mode !== 'manual' ||
    typeof row.external_reference !== 'string' ||
    typeof row.currency !== 'string' ||
    typeof row.status !== 'string' ||
    !/^[a-z_]{1,64}$/.test(row.status) ||
    typeof row.total_amount !== 'string' ||
    !Number.isFinite(createdAt.getTime()) ||
    !Array.isArray(methods.not_allowed_types) ||
    !methods.not_allowed_types.includes('ticket')
  )
    return invalid();
  return {
    id,
    externalReference: row.external_reference,
    amountMinor: minorUnits(row.total_amount),
    currency: row.currency,
    collectorId: identifier(row.user_id),
    status: row.status,
    checkoutUrl: orderCheckoutUrl(row.checkout_url, id),
    expirationSeconds: orderDuration(row.expiration_time),
    createdAt,
  };
};

// Reuses the same credential, timeout, safe HTTP error handling and injected fetch as Premium.
// No SDK/card data. Currency is derived by MP from the seller's country, not a request field.
export class MercadoPagoOrdersProvider
  extends MercadoPagoProvider
  implements PointCheckoutProvider
{
  protected override async request(
    path: string,
    body?: unknown,
    method = body === undefined ? 'GET' : 'POST',
    headers: Readonly<Record<string, string>> = {},
  ): Promise<unknown> {
    try {
      return await super.request(path, body, method, headers);
    } catch (error) {
      if (error instanceof SubscriptionProviderError && [409, 423].includes(error.httpStatus ?? 0))
        throw new SubscriptionProviderError(
          'UNKNOWN',
          error.httpStatus === 423 ? 'MP_ORDER_LOCKED' : 'MP_ORDER_IDEMPOTENCY_CONFLICT',
          true,
          error.httpStatus,
        );
      throw error;
    }
  }

  async createOrder(input: PointOrderTerms): Promise<RemotePointOrder> {
    if (
      input.currency !== 'ARS' ||
      input.amountMinor <= 0n ||
      input.amountMinor > 9223372036854775807n ||
      !Number.isInteger(input.expirationSeconds) ||
      input.expirationSeconds < 1 ||
      input.expirationSeconds > 7200
    )
      throw new SubscriptionProviderError('REJECTED', 'POINT_CHECKOUT_UNSUPPORTED_TERMS', false);
    const amount = `${input.amountMinor / 100n}.${(input.amountMinor % 100n).toString().padStart(2, '0')}`;
    return parseOrder(
      await this.request(
        '/v1/orders',
        {
          type: 'online',
          processing_mode: 'manual',
          capture_mode: 'automatic_async',
          total_amount: amount,
          external_reference: input.localPurchaseId,
          expiration_time: `PT${input.expirationSeconds}S`,
          items: [{ title: input.name, quantity: 1, unit_price: amount }],
          config: {
            online: {
              success_url: input.backUrl,
              failure_url: input.backUrl,
              pending_url: input.backUrl,
            },
            payment_method: { not_allowed_types: ['ticket'] },
          },
        },
        'POST',
        { 'X-Idempotency-Key': input.idempotencyKey },
      ),
    );
  }

  async getOrder(id: string): Promise<RemotePointOrder> {
    const row = parseOrder(await this.request(`/v1/orders/${encodeURIComponent(identifier(id))}`));
    return row.id === id ? row : invalid();
  }

  async findOrders(reference: string, from: Date, to: Date): Promise<RemotePointOrder[]> {
    if (
      !Number.isFinite(from.getTime()) ||
      !Number.isFinite(to.getTime()) ||
      to < from ||
      to.getTime() - from.getTime() > 30 * 86400000
    )
      return invalid();
    const ids = new Set<string>();
    let offset = 0;
    let expectedTotal: number | undefined;
    for (let pageIndex = 0; pageIndex < 100; pageIndex++) {
      const query = new URLSearchParams({
        begin_date: from.toISOString(),
        end_date: to.toISOString(),
        external_reference: reference,
        offset: String(offset),
      });
      const page = object(await this.request(`/v1/orders?${query}`));
      const paging = object(page.paging);
      for (const field of ['total', 'limit', 'offset'])
        if (
          !['string', 'number'].includes(typeof paging[field]) ||
          !/^\d+$/.test(String(paging[field]))
        )
          return invalid();
      const total = Number(paging.total);
      const limit = Number(paging.limit);
      if (
        !Array.isArray(page.data) ||
        !Number.isSafeInteger(total) ||
        total < 0 ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        Number(paging.offset) !== offset ||
        (expectedTotal !== undefined && expectedTotal !== total) ||
        page.data.length > limit ||
        page.data.length > total - offset
      )
        return invalid();
      expectedTotal = total;
      for (const raw of page.data) {
        const row = object(raw);
        // Do not trust search filtering; authoritative detail is fetched separately.
        if (row.external_reference !== reference) return invalid();
        const id = identifier(row.id);
        if (ids.has(id)) return invalid();
        ids.add(id);
      }
      offset += page.data.length;
      if (offset === total) return Promise.all([...ids].map((id) => this.getOrder(id)));
      if (!page.data.length) return invalid();
    }
    return invalid();
  }
}
