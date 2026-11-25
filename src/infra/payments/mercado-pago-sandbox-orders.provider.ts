import { MercadoPagoOrdersProvider } from './mercado-pago-orders.provider.js';
import { identifier, object } from './mercado-pago.provider.js';
import { SubscriptionProviderError } from './subscription-provider.js';
import type { PointOrderTerms } from './point-checkout-provider.js';

// Manual test tooling only. The normal Premium/Orders providers are unchanged.
export class MercadoPagoSandboxOrdersProvider extends MercadoPagoOrdersProvider {
  private verified = false;
  constructor(
    token: string,
    private readonly collectorId: string,
    timeoutMs = 10000,
    fetcher: typeof fetch = fetch,
  ) {
    super(token, timeoutMs, fetcher);
  }

  async verifyTestSeller(): Promise<void> {
    if (this.verified) return;
    // Official MP integration uses /users/me and tags:test_user to distinguish test sellers.
    // Unknown/missing markers fail closed; a token prefix is NOT an environment check.
    const seller = object(await this.request('/users/me'));
    if (
      identifier(seller.id) !== this.collectorId ||
      seller.site_id !== 'MLA' ||
      !Array.isArray(seller.tags) ||
      !seller.tags.includes('test_user')
    )
      throw new SubscriptionProviderError('REJECTED', 'POINTS_TEST_SELLER_NOT_VERIFIED', false);
    this.verified = true;
  }

  override async createOrder(input: PointOrderTerms) {
    await this.verifyTestSeller();
    return super.createOrder(input);
  }

  override async getOrder(id: string) {
    await this.verifyTestSeller();
    return super.getOrder(id);
  }

  override async findOrders(reference: string, from: Date, to: Date) {
    await this.verifyTestSeller();
    return super.findOrders(reference, from, to);
  }
}
