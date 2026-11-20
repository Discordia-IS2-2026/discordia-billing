import type { PrismaClient } from '../../generated/prisma/client.js';
import { serializableTransaction } from '../../infra/database/transaction.js';
import type { PointCheckoutProvider } from '../../infra/payments/point-checkout-provider.js';
import type { PointCheckoutService } from './checkout.service.js';
import { assertPointOrderTerms } from './checkout.service.js';
import type { PointCheckoutRepository } from './checkout.repository.js';
import type { PointsService } from './points.service.js';
import { uniqueRetry } from './points.repository.js';
import { PointsSandboxError } from './sandbox.config.js';
import type { PointPaymentsService } from './payments.service.js';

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
  | { action: 'inspect' | 'recover' | 'reconcile'; purchaseId: string }
  | { action: 'balance'; userId: string }
  | { action: 'ledger'; userId: string; afterVersion?: string };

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
  if (
    (action === 'inspect' || action === 'recover' || action === 'reconcile') &&
    args.length === 2 &&
    a &&
    uuid.test(a)
  )
    return { action, purchaseId: a.toLowerCase() };
  if (action === 'balance' && args.length === 2 && a && uuid.test(a))
    return { action, userId: a.toLowerCase() };
  if (
    action === 'ledger' &&
    (args.length === 2 || args.length === 3) &&
    a &&
    uuid.test(a) &&
    (b === undefined || /^(0|[1-9][0-9]{0,18})$/.test(b))
  )
    return { action, userId: a.toLowerCase(), ...(b === undefined ? {} : { afterVersion: b }) };
  throw new PointsSandboxError(
    'POINTS_TEST_USAGE: check | package | purchase <user-uuid> <package-uuid> <key> | checkout <user-uuid> <purchase-uuid> | inspect <purchase-uuid> | recover <purchase-uuid> | reconcile <purchase-uuid> | balance <user-uuid> | ledger <user-uuid> [after-version]',
  );
}

export interface SandboxDependencies {
  db: PrismaClient;
  points: Pick<PointsService, 'startPurchase'>;
  checkouts: Pick<PointCheckoutService, 'start' | 'recover'>;
  repository: Pick<PointCheckoutRepository, 'find'>;
  provider: PointCheckoutProvider & { verifyTestSeller(): Promise<void> };
  collectorId: string;
  payments?: Pick<PointPaymentsService, 'reconcile'>;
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
  if (action.action === 'balance' || action.action === 'ledger') {
    const wallet = await db.wallet.findUnique({ where: { userId: action.userId } });
    if (action.action === 'balance')
      return {
        operation: 'points.test.balance',
        readOnly: true,
        data: {
          balance: String(wallet?.balance ?? 0n),
          version: String(wallet?.version ?? 0n),
          exists: !!wallet,
        },
      };
    const entries = wallet
      ? await db.ledgerEntry.findMany({
          where: { walletId: wallet.id, version: { gt: BigInt(action.afterVersion ?? '0') } },
          orderBy: { version: 'asc' },
          take: 51,
        })
      : [];
    return {
      operation: 'points.test.ledger',
      readOnly: true,
      data: {
        entries: entries.slice(0, 50).map((e) => ({
          id: e.id,
          type: e.type,
          delta: String(e.delta),
          balanceAfter: String(e.balanceAfter),
          version: String(e.version),
          originType: e.originType,
          originId: e.originId,
          createdAt: e.createdAt,
        })),
        nextVersion: entries.length > 50 ? String(entries[49]!.version) : null,
      },
    };
  }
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
  if (action.action === 'reconcile') {
    if (!dependencies.payments) throw new PointsSandboxError('POINTS_TEST_APPLICATION_ID_REQUIRED');
    return {
      operation: 'points.test.reconcile',
      readOnly: false,
      data: await dependencies.payments.reconcile(action.purchaseId),
    };
  }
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
      accreditationImplemented: true,
      creditedAt: row.purchase.creditedAt,
      reviewRequired: row.purchase.paymentReviewRequired,
    },
  };
}
