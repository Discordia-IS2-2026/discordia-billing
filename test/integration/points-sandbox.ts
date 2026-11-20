import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { MercadoPagoSandboxOrdersProvider } from '../../src/infra/payments/mercado-pago-sandbox-orders.provider.js';
import { PointsRepository, PointsService } from '../../src/modules/points/index.js';
import { PointCheckoutRepository } from '../../src/modules/points/checkout.repository.js';
import { PointCheckoutService } from '../../src/modules/points/checkout.service.js';
import { runPointsSandbox, sandboxPackage } from '../../src/modules/points/sandbox.command.js';
import { createLogger } from '../../src/logging/logger.js';

export async function pointsSandboxTests(t: TestContext, db: PrismaClient) {
  await t.test(
    'manual sandbox flow enables only its fixture, reuses intents/checkout and inspects remote payment status without local writes',
    async () => {
      const calls: string[] = [];
      let order: Record<string, unknown> | undefined;
      let posts = 0;
      const provider = new MercadoPagoSandboxOrdersProvider(
        'fake-test-token',
        '123',
        10000,
        async (input, init) => {
          const url = new URL(String(input));
          calls.push(`${init?.method} ${url.pathname}`);
          if (url.pathname === '/users/me')
            return Response.json({
              id: '123',
              site_id: 'MLA',
              tags: ['test_user'],
              email: 'private@example.test',
            });
          if (init?.method === 'POST') {
            posts++;
            const body = JSON.parse(String(init.body)) as Record<string, unknown>;
            order = {
              ...body,
              id: 'ORDSANDBOX1',
              currency: 'ARS',
              user_id: '123',
              status: 'created',
              created_date: new Date().toISOString(),
              checkout_url:
                'https://www.mercadopago.com.ar/checkout/v1/redirect?order_id=ORDSANDBOX1',
              client_token: 'must-not-print',
            };
          }
          assert.ok(order);
          return Response.json(order);
        },
      );
      const repository = new PointCheckoutRepository(db);
      const dependencies = {
        db,
        provider,
        repository,
        collectorId: '123',
        points: new PointsService(new PointsRepository(db)),
        checkouts: new PointCheckoutService(
          repository,
          provider,
          { collectorId: '123', backUrl: 'https://example.test/return' },
          createLogger('silent'),
        ),
      };
      const financialCounts = () =>
        Promise.all([
          db.premiumSubscription.count(),
          db.premiumPayment.count(),
          db.premiumPeriod.count(),
          db.wallet.count(),
          db.ledgerEntry.count(),
        ]);
      const financialBefore = await financialCounts();
      const otherPackages = await db.pointPackage.findMany();
      const check = await runPointsSandbox({ action: 'check' }, dependencies);
      assert.equal('testSellerVerified' in check && check.testSellerVerified, true);
      const pack = await runPointsSandbox({ action: 'package' }, dependencies);
      assert.ok(pack.data && 'id' in pack.data);
      const packageId = pack.data.id;
      assert.ok(typeof packageId === 'string');
      assert.equal(
        (await db.pointPackage.findUniqueOrThrow({ where: { id: packageId } })).enabled,
        true,
      );
      await runPointsSandbox({ action: 'package' }, dependencies);
      assert.equal(await db.pointPackage.count({ where: { code: sandboxPackage.code } }), 1);
      for (const before of otherPackages)
        assert.deepEqual(await db.pointPackage.findUnique({ where: { id: before.id } }), before);
      const userId = randomUUID();
      const action = { action: 'purchase', userId, packageId, key: 'manual-key' } as const;
      const purchase = await runPointsSandbox(action, dependencies);
      assert.ok(purchase.data && 'purchaseId' in purchase.data);
      const purchaseId = purchase.data.purchaseId;
      assert.ok(typeof purchaseId === 'string');
      const replay = await runPointsSandbox(action, dependencies);
      assert.ok('created' in replay && !replay.created);
      const checkout = await runPointsSandbox(
        { action: 'checkout', userId, purchaseId },
        dependencies,
      );
      assert.ok(checkout.data && 'checkoutUrl' in checkout.data && checkout.data.checkoutUrl);
      assert.deepEqual(
        await runPointsSandbox({ action: 'checkout', userId, purchaseId }, dependencies),
        checkout,
      );
      assert.equal(posts, 1);
      assert.ok(order);
      order.status = 'processed';
      order.total_paid_amount = '100.00';
      const localBefore = await Promise.all([
        db.pointPurchase.findUnique({ where: { id: purchaseId } }),
        repository.find(purchaseId),
        db.pointPayment.findMany({ where: { purchaseId } }),
      ]);
      const callCount = calls.length;
      const inspected = await runPointsSandbox({ action: 'inspect', purchaseId }, dependencies);
      assert.ok(inspected.data && 'remoteOrderStatus' in inspected.data);
      assert.equal(inspected.data.remoteOrderStatus, 'processed');
      assert.equal(inspected.data.storedProviderStatus, 'created');
      assert.equal(inspected.data.localPurchaseStatus, 'PENDING_PAYMENT');
      assert.equal(inspected.data.localStateUpdated, false);
      assert.deepEqual(calls.slice(callCount), ['GET /v1/orders/ORDSANDBOX1']);
      assert.deepEqual(
        await Promise.all([
          db.pointPurchase.findUnique({ where: { id: purchaseId } }),
          repository.find(purchaseId),
          db.pointPayment.findMany({ where: { purchaseId } }),
        ]),
        localBefore,
      );
      assert.deepEqual(await financialCounts(), financialBefore);
      assert.doesNotMatch(
        JSON.stringify(inspected),
        /private@example|must-not-print|fake-test-token|checkout_url|total_paid_amount/,
      );
      await assert.rejects(
        runPointsSandbox({ action: 'checkout', userId: randomUUID(), purchaseId }, dependencies),
        { code: 'POINT_PURCHASE_NOT_FOUND' },
      );
      const other = otherPackages[0];
      assert.ok(other);
      await assert.rejects(
        runPointsSandbox(
          { action: 'purchase', userId, packageId: other.id, key: 'other' },
          dependencies,
        ),
        { code: 'POINTS_TEST_PACKAGE_REQUIRED' },
      );
      await assert.rejects(
        runPointsSandbox({ action: 'inspect', purchaseId: randomUUID() }, dependencies),
        { code: 'POINTS_TEST_PURCHASE_REQUIRED' },
      );
    },
  );

  await t.test(
    'sandbox package conflicts preserve previous edits and do not silently enable changed commercial terms',
    async () => {
      const provider = {
        verifyTestSeller: async () => {},
        createOrder: async () => {
          throw new Error('not used');
        },
        getOrder: async () => {
          throw new Error('not used');
        },
        findOrders: async () => [],
      };
      const repository = new PointCheckoutRepository(db);
      const dependencies = {
        db,
        provider,
        repository,
        collectorId: '123',
        points: new PointsService(new PointsRepository(db)),
        checkouts: new PointCheckoutService(
          repository,
          provider,
          { collectorId: '123', backUrl: 'https://example.test' },
          createLogger('silent'),
        ),
      };
      const changed = await db.pointPackage.update({
        where: { code: sandboxPackage.code },
        data: { enabled: false, amountMinor: 20000n },
      });
      await assert.rejects(runPointsSandbox({ action: 'package' }, dependencies), {
        code: 'POINTS_TEST_PACKAGE_TERMS_CHANGED',
      });
      assert.deepEqual(await db.pointPackage.findUnique({ where: { id: changed.id } }), changed);
    },
  );
}
