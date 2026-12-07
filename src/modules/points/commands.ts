import type { PrismaClient } from '../../generated/prisma/client.js';
import { serializableTransaction } from '../../infra/database/transaction.js';
import type { PointCheckoutProvider } from '../../infra/payments/point-checkout-provider.js';
import type { PointCheckoutService } from './checkout.service.js';
import { assertPointOrderTerms } from './checkout.service.js';
import type { PointCheckoutRepository } from './checkout.repository.js';
import type { PointsService } from './points.service.js';
import { uniqueRetry } from './points.repository.js';
import type { PointPaymentsService } from './payments.service.js';

export const sandboxPackage = {
  code: 'points-sandbox-100',
  name: 'Prueba sandbox: 100 puntos',
  points: 100n,
  amountMinor: 10000n,
  currency: 'ARS',
} as const;

export class PointsCommandError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export type PointsAction =
  | { action: 'check' }
  | { action: 'packages' }
  | { action: 'package' }
  | { action: 'purchase'; userId: string; packageId: string; key: string }
  | { action: 'checkout'; userId: string; purchaseId: string }
  | { action: 'inspect' | 'recover' | 'reconcile'; purchaseId: string }
  | { action: 'balance'; userId: string }
  | { action: 'ledger'; userId: string; afterVersion?: string };

const uuid = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export function parsePointsArgs(args: string[], errorPrefix = 'POINTS'): PointsAction {
  const [action, a, b, c] = args;
  if ((action === 'check' || action === 'package' || action === 'packages') && args.length === 1)
    return { action };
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
    (b === undefined || (/^(0|[1-9][0-9]{0,18})$/.test(b) && BigInt(b) <= 9223372036854775807n))
  )
    return { action, userId: a.toLowerCase(), ...(b === undefined ? {} : { afterVersion: b }) };
  throw new PointsCommandError(
    `${errorPrefix}_USAGE: check | packages | package | purchase <user-uuid> <package-uuid> <key> | checkout <user-uuid> <purchase-uuid> | inspect <purchase-uuid> | recover <purchase-uuid> | reconcile <purchase-uuid> | balance <user-uuid> | ledger <user-uuid> [after-version]`,
  );
}

export interface PointsCommandDependencies {
  db: PrismaClient;
  points: Pick<PointsService, 'startPurchase'> & Partial<Pick<PointsService, 'listPackages'>>;
  checkouts?: Pick<PointCheckoutService, 'start' | 'recover'>;
  repository: Pick<PointCheckoutRepository, 'find'>;
  provider?: PointCheckoutProvider & { verifyTestSeller(): Promise<void> };
  collectorId?: string;
  payments?: Pick<PointPaymentsService, 'reconcile'>;
}

// Explicit manual actions only. No workers or automatic checkout/browser opening.
export async function runPointsCommand(
  action: PointsAction,
  dependencies: PointsCommandDependencies,
  sandbox = false,
) {
  const { db, points, checkouts, repository, provider, collectorId } = dependencies;
  const operation = `points${sandbox ? '.test' : ''}.${action.action}`;
  const error = (suffix: string) =>
    new PointsCommandError(`${sandbox ? 'POINTS_TEST' : 'POINTS'}_${suffix}`);
  if (sandbox || action.action === 'check') {
    if (!provider) throw error('PROVIDER_REQUIRED');
    await provider.verifyTestSeller();
  }
  if (action.action === 'check')
    return {
      operation,
      testSellerVerified: true,
      applicationOrdersAccessVerified: false,
      note: 'Seller is a test account. Orders scope is verified only by the manual checkout request.',
    };
  if (action.action === 'packages') {
    if (!points.listPackages) throw error('CATALOG_UNAVAILABLE');
    return {
      operation,
      readOnly: true,
      data: {
        packages: (await points.listPackages()).map((pack) => ({
          id: pack.id,
          code: pack.code,
          name: pack.name,
          points: String(pack.points),
          amountMinor: String(pack.amountMinor),
          currency: pack.currency,
          enabled: pack.enabled,
        })),
      },
    };
  }
  if (action.action === 'balance' || action.action === 'ledger') {
    const wallet = await db.wallet.findUnique({ where: { userId: action.userId } });
    if (action.action === 'balance')
      return {
        operation,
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
      operation,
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
          throw error('PACKAGE_TERMS_CHANGED');
        return tx.pointPackage.upsert({
          where: { code: sandboxPackage.code },
          update: { enabled: true },
          create: { ...sandboxPackage, enabled: true },
        });
      }),
    );
    return {
      operation,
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
    // Only the isolated wrapper restricts purchases to its fixture. The normal
    // CLI delegates enabled-package/snapshot validation to PointsService.
    if (sandbox) {
      const pack = await db.pointPackage.findUnique({ where: { id: action.packageId } });
      if (!pack || pack.code !== sandboxPackage.code) throw error('PACKAGE_REQUIRED');
    }
    const result = await points.startPurchase({
      userId: action.userId,
      packageId: action.packageId,
      idempotencyKey: action.key,
    });
    return {
      operation,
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
  if (!purchase || (sandbox && purchase.packageCode !== sandboxPackage.code))
    throw error('PURCHASE_REQUIRED');
  if (action.action === 'reconcile') {
    if (!dependencies.payments)
      throw error(sandbox ? 'APPLICATION_ID_REQUIRED' : 'PAYMENT_CONFIGURATION_REQUIRED');
    return {
      operation,
      readOnly: false,
      data: await dependencies.payments.reconcile(action.purchaseId),
    };
  }
  if (action.action === 'checkout' || action.action === 'recover') {
    if (!checkouts) throw error('CHECKOUT_UNAVAILABLE');
    const result =
      action.action === 'checkout'
        ? await checkouts.start(action.userId, action.purchaseId)
        : await checkouts.recover(action.purchaseId);
    return { operation, data: result };
  }
  const row = await repository.find(action.purchaseId);
  if (!row?.providerOrderId) throw error('ORDER_ID_UNKNOWN_USE_RECOVER');
  if (!provider || !collectorId) throw error('PROVIDER_REQUIRED');
  const remote = await provider.getOrder(row.providerOrderId);
  assertPointOrderTerms(row, remote, collectorId);
  // Intentionally no reconcile(), confirm(), update() or response body dump here.
  return {
    operation,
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
      verification: {
        closedAt: row.verificationClosedAt,
        blocked: row.verifyBlocked,
        errorCode: row.verifyErrorCode,
        nextAt: row.nextVerifyAt,
      },
      reviewRequired: row.purchase.paymentReviewRequired,
    },
  };
}
