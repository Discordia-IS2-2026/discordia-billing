import type { PrismaClient } from '../../generated/prisma/client.js';
import { serializableTransaction } from '../../infra/database/transaction.js';
import type { PointCheckoutProvider } from '../../infra/payments/point-checkout-provider.js';
import type { PointCheckoutService } from './checkout.service.js';
import { assertPointOrderTerms } from './checkout.service.js';
import type { PointCheckoutRepository } from './checkout.repository.js';
import type { PointsService } from './points.service.js';
import { uniqueRetry } from './points.repository.js';
import { PointsSandboxError } from './sandbox.config.js';

export const sandboxPackage = {
  code: 'points-sandbox-100',
  name: 'Prueba sandbox: 100 puntos',
  points: 100n,
  amountMinor: 10000n,
  currency: 'ARS',
} as const;

export type PointsSandboxAction =
  | { action: 'check' }
  | { action: 'package' }
  | { action: 'purchase'; userId: string; packageId: string; key: string }
  | { action: 'checkout'; userId: string; purchaseId: string }
  | { action: 'inspect' | 'recover'; purchaseId: string };

const uuid = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export function parsePointsSandboxArgs(args: string[]): PointsSandboxAction {
  const [action, a, b, c] = args;
  if ((action === 'check' || action === 'package') && args.length === 1) return { action };
  if (
    action === 'purchase' &&
    args.length === 4 &&
    a &&
    uuid.test(a) &&
    b &&
    uuid.test(b) &&
    c &&
    /^[!-~]{1,128}$/.test(c)
  )
    return { action, userId: a.toLowerCase(), packageId: b.toLowerCase(), key: c };
  if (action === 'checkout' && args.length === 3 && a && uuid.test(a) && b && uuid.test(b))
    return { action, userId: a.toLowerCase(), purchaseId: b.toLowerCase() };
  if ((action === 'inspect' || action === 'recover') && args.length === 2 && a && uuid.test(a))
    return { action, purchaseId: a.toLowerCase() };
  throw new PointsSandboxError(
    'POINTS_TEST_USAGE: check | package | purchase <user-uuid> <package-uuid> <key> | checkout <user-uuid> <purchase-uuid> | inspect <purchase-uuid> | recover <purchase-uuid>',
  );
}

export interface SandboxDependencies {
  db: PrismaClient;
  points: Pick<PointsService, 'startPurchase'>;
  checkouts: Pick<PointCheckoutService, 'start' | 'recover'>;
  repository: Pick<PointCheckoutRepository, 'find'>;
  provider: PointCheckoutProvider & { verifyTestSeller(): Promise<void> };
  collectorId: string;
}

// Explicit manual actions only. No workers or automatic checkout/browser opening.
export async function runPointsSandbox(
  action: PointsSandboxAction,
  dependencies: SandboxDependencies,
) {
  const { db, points, checkouts, repository, provider, collectorId } = dependencies;
  await provider.verifyTestSeller(); // Before enabling catalog or making any local/external writes.
  if (action.action === 'check')
    return {
      operation: 'points.test.check',
      testSellerVerified: true,
      applicationOrdersAccessVerified: false,
      note: 'Seller is a test account. Orders scope is verified only by the manual checkout request.',
    };
  if (action.action === 'package') {
    const pack = await uniqueRetry(() =>
      serializableTransaction(db, async (tx) => {
        const existing = await tx.pointPackage.findUnique({ where: { code: sandboxPackage.code } });
        if (
          existing &&
          (existing.points !== sandboxPackage.points ||
            existing.amountMinor !== sandboxPackage.amountMinor ||
            existing.currency !== sandboxPackage.currency ||
            existing.name !== sandboxPackage.name)
        )
          throw new PointsSandboxError('POINTS_TEST_PACKAGE_TERMS_CHANGED');
        return tx.pointPackage.upsert({
          where: { code: sandboxPackage.code },
          update: { enabled: true },
          create: { ...sandboxPackage, enabled: true },
        });
      }),
    );
    return {
      operation: 'points.test.package',
      data: {
        id: pack.id,
        code: pack.code,
        points: pack.points.toString(),
        amountMinor: pack.amountMinor.toString(),
        currency: pack.currency,
        enabled: pack.enabled,
      },
    };
  }
  if (action.action === 'purchase') {
    // Restrict this helper to its own fixture; it cannot enable/buy commercial packages.
    const pack = await db.pointPackage.findUnique({ where: { id: action.packageId } });
    if (!pack || pack.code !== sandboxPackage.code)
      throw new PointsSandboxError('POINTS_TEST_PACKAGE_REQUIRED');
    const result = await points.startPurchase({
      userId: action.userId,
      packageId: action.packageId,
      idempotencyKey: action.key,
    });
    return {
      operation: 'points.test.purchase',
      created: result.created,
      data: {
        purchaseId: result.data.id,
        status: result.data.status,
        points: result.data.points.toString(),
        amountMinor: result.data.amountMinor.toString(),
        currency: result.data.currency,
        expiresAt: result.data.expiresAt.toISOString(),
      },
    };
  }
  const purchase = await db.pointPurchase.findUnique({ where: { id: action.purchaseId } });
  if (!purchase || purchase.packageCode !== sandboxPackage.code)
    throw new PointsSandboxError('POINTS_TEST_PURCHASE_REQUIRED');
  if (action.action === 'checkout' || action.action === 'recover') {
    const result =
      action.action === 'checkout'
        ? await checkouts.start(action.userId, action.purchaseId)
        : await checkouts.recover(action.purchaseId);
    return { operation: `points.test.${action.action}`, data: result };
  }
  const row = await repository.find(action.purchaseId);
  if (!row?.providerOrderId)
    throw new PointsSandboxError('POINTS_TEST_ORDER_ID_UNKNOWN_USE_RECOVER');
  const remote = await provider.getOrder(row.providerOrderId);
  assertPointOrderTerms(row, remote, collectorId);
  // Intentionally no reconcile(), confirm(), update() or response body dump here.
  return {
    operation: 'points.test.inspect',
    readOnly: true,
    data: {
      purchaseId: row.purchaseId,
      providerOrderId: remote.id,
      localPurchaseStatus: row.purchase.status,
      localCheckoutStatus: row.status,
      storedProviderStatus: row.providerStatus,
      remoteOrderStatus: remote.status,
      amountMinor: remote.amountMinor.toString(),
      currency: remote.currency,
      expiresAt: row.purchase.expiresAt.toISOString(),
      localStateUpdated: false,
      accreditationImplemented: false,
    },
  };
}
