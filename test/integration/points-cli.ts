import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { loadPointsCliConfig } from '../../src/modules/points/cli.config.js';
import { runOperationalPoints } from '../../src/modules/points/cli.command.js';
import { createPointsCommandDependencies } from '../../src/modules/points/cli.dependencies.js';

export async function pointsCliTests(t: TestContext, db: PrismaClient, url: string) {
  await t.test(
    'normal CLI shares Billing database with Premium without changing history; end-to-end sandbox checkout/reconcile is idempotent',
    async () => {
      const env = {
        NODE_ENV: 'test',
        DATABASE_URL: url,
        POINTS_CLI_ALLOW_WRITES: 'true',
        POINTS_CHECKOUT_ENABLED: 'true',
        MERCADOPAGO_POINTS_ACCESS_TOKEN: 'points-token',
        MERCADOPAGO_POINTS_BACK_URL: 'https://example.test/return',
        MERCADOPAGO_POINTS_COLLECTOR_ID: '123',
        MERCADOPAGO_POINTS_APPLICATION_ID: '456',
        MERCADOPAGO_POINTS_NOTIFICATIONS_SECRET: 's'.repeat(32),
        MERCADOPAGO_POINTS_LIVE_MODE: 'false',
        MERCADOPAGO_ACCESS_TOKEN: 'premium-not-used',
        MERCADOPAGO_BACK_URL: 'https://example.test/premium',
      };
      const readonly = { action: 'packages' } as const;
      const config = loadPointsCliConfig(env, readonly);
      const userId = randomUUID();
      const packageCode = `cli-${randomUUID()}`;
      const history = () =>
        Promise.all([
          db.premiumSubscription.findMany({ orderBy: { id: 'asc' } }),
          db.premiumPayment.findMany({ orderBy: { id: 'asc' } }),
          db.premiumPeriod.findMany({ orderBy: { id: 'asc' } }),
          db.pointPackage.findMany({
            where: { code: { not: packageCode } },
            orderBy: { id: 'asc' },
          }),
          db.pointPurchase.findMany({ where: { userId: { not: userId } }, orderBy: { id: 'asc' } }),
          db.pointPayment.findMany({
            where: { purchase: { userId: { not: userId } } },
            orderBy: { id: 'asc' },
          }),
          db.pointCharge.findMany({
            where: { purchase: { userId: { not: userId } } },
            orderBy: { id: 'asc' },
          }),
          db.wallet.findMany({ where: { userId: { not: userId } }, orderBy: { id: 'asc' } }),
          db.ledgerEntry.findMany({
            where: { wallet: { userId: { not: userId } } },
            orderBy: { id: 'asc' },
          }),
        ]);
      const before = await history();
      const pack = await db.pointPackage.create({
        data: {
          code: packageCode,
          name: 'Local package',
          points: 100n,
          amountMinor: 10000n,
          currency: 'ARS',
          enabled: true,
        },
      });
      const calls: { method: string; path: string }[] = [];
      const orderId = `ORD-${randomUUID()}`;
      let order: Record<string, unknown> | undefined;
      const deps = createPointsCommandDependencies(
        db,
        config.points.intentTtlMinutes,
        {
          token: config.points.provider!.accessToken,
          collectorId: '123',
          applicationId: '456',
          backUrl: 'https://example.test/return',
          timeoutMs: 10000,
        },
        async (input, init) => {
          assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer points-token');
          const path = new URL(String(input)).pathname;
          const method = init?.method ?? 'GET';
          calls.push({ method, path });
          if (path === '/users/me')
            return Response.json({ id: '123', site_id: 'MLA', tags: ['test_user'] });
          assert.ok(path === '/v1/orders' || path === `/v1/orders/${orderId}`);
          if (method === 'POST') {
            order = {
              ...JSON.parse(String(init?.body)),
              id: orderId,
              user_id: '123',
              integration_data: { application_id: '456' },
              live_mode: false,
              currency: 'ARS',
              created_date: new Date().toISOString(),
              last_updated_date: new Date().toISOString(),
              status: 'created',
              status_detail: 'created',
              total_paid_amount: '0.00',
              transactions: { payments: [] },
              checkout_url: `https://www.mercadopago.com.ar/checkout/v1/redirect?order_id=${orderId}`,
            };
          }
          assert.ok(order);
          return Response.json(order);
        },
      );
      const packages = await runOperationalPoints(readonly, deps, config, env);
      assert.ok(packages.data && 'packages' in packages.data && packages.data.packages);
      assert.ok(packages.data.packages.some((p) => p.id === pack.id));
      assert.equal(calls.length, 0);
      const purchaseAction = {
        action: 'purchase',
        userId,
        packageId: pack.id,
        key: 'cli-repeat',
      } as const;
      const purchase = await runOperationalPoints(purchaseAction, deps, config, env);
      assert.ok(
        purchase.data &&
          'purchaseId' in purchase.data &&
          typeof purchase.data.purchaseId === 'string',
      );
      const purchaseId = purchase.data.purchaseId;
      const replay = await runOperationalPoints(purchaseAction, deps, config, env);
      assert.equal('created' in replay && replay.created, false);
      const checkoutAction = { action: 'checkout', userId, purchaseId } as const;
      const checkout = await runOperationalPoints(checkoutAction, deps, config, env);
      assert.ok(checkout.data && 'checkoutUrl' in checkout.data && checkout.data.checkoutUrl);
      await runOperationalPoints(checkoutAction, deps, config, env);
      assert.equal(calls.filter((c) => c.method === 'POST').length, 1);
      assert.ok(order);
      Object.assign(order, {
        status: 'processed',
        status_detail: 'accredited',
        total_paid_amount: '100.00',
        last_updated_date: new Date().toISOString(),
        transactions: {
          payments: [
            {
              id: `PAY-${randomUUID()}`,
              amount: '100.00',
              paid_amount: '100.00',
              status: 'processed',
              status_detail: 'accredited',
            },
          ],
        },
      });
      const financialBefore = await Promise.all([
        db.pointCharge.count(),
        db.ledgerEntry.count(),
        db.pointPurchase.findUnique({ where: { id: purchaseId } }),
      ]);
      const inspected = await runOperationalPoints(
        { action: 'inspect', purchaseId },
        deps,
        config,
        env,
      );
      assert.ok('readOnly' in inspected && inspected.readOnly);
      assert.deepEqual(
        await Promise.all([
          db.pointCharge.count(),
          db.ledgerEntry.count(),
          db.pointPurchase.findUnique({ where: { id: purchaseId } }),
        ]),
        financialBefore,
      );
      for (let i = 0; i < 2; i++) {
        const result = await runOperationalPoints(
          { action: 'reconcile', purchaseId },
          deps,
          config,
          env,
        );
        assert.ok(result.data && 'credited' in result.data && result.data.credited);
      }
      const balance = await runOperationalPoints({ action: 'balance', userId }, deps, config, env);
      assert.deepEqual(balance.data, { balance: '100', version: '1', exists: true });
      const ledger = await runOperationalPoints({ action: 'ledger', userId }, deps, config, env);
      assert.ok(ledger.data && 'entries' in ledger.data && ledger.data.entries);
      assert.equal(ledger.data.entries.length, 1);
      assert.equal(ledger.data.entries[0]?.originId, purchaseId);
      assert.equal(await db.pointCharge.count({ where: { purchaseId } }), 1);
      assert.deepEqual(await history(), before);
      assert.equal(
        calls.some((c) => c.path.startsWith('/preapproval')),
        false,
      );
    },
  );
  await t.test(
    'normal CLI read-only balance/ledger need no MP credentials and never create wallets',
    async () => {
      const env = { NODE_ENV: 'test', DATABASE_URL: url };
      const userId = randomUUID();
      const config = loadPointsCliConfig(env, { action: 'balance', userId });
      const deps = createPointsCommandDependencies(db, 30, null);
      const result = await runOperationalPoints({ action: 'balance', userId }, deps, config, env);
      assert.deepEqual(result.data, { balance: '0', version: '0', exists: false });
      await runOperationalPoints({ action: 'ledger', userId }, deps, config, env);
      assert.equal(await db.wallet.count({ where: { userId } }), 0);
      // Execute the real entry point with the runner's temporary URL, not .env.
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        ...env,
        DOTENV_CONFIG_PATH: '/dev/null',
        POINTS_CHECKOUT_ENABLED: 'false',
      };
      for (const key of Object.keys(childEnv))
        if (key.startsWith('MERCADOPAGO_') || key.startsWith('POINTS_TEST_')) delete childEnv[key];
      const output = execFileSync(
        process.execPath,
        ['--import', 'tsx', 'src/points.ts', 'balance', userId],
        { cwd: fileURLToPath(new URL('../../', import.meta.url)), env: childEnv, encoding: 'utf8' },
      );
      assert.deepEqual(JSON.parse(output), {
        operation: 'points.balance',
        readOnly: true,
        data: { balance: '0', version: '0', exists: false },
      });
      assert.equal(await db.wallet.count({ where: { userId } }), 0);
    },
  );
}
