import {
  PointPurchaseStatus,
  PointCheckoutStatus,
  LedgerEntryType,
} from '../../generated/prisma/enums.js';

const uuid = { type: 'string', format: 'uuid' };
const integer = { type: 'string', pattern: '^[0-9]+$', example: '100' };
const date = { type: 'string', format: 'date-time' };
const nullableDate = { ...date, nullable: true };
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const envelope = (data: object) => ({ type: 'object', required: ['data'], properties: { data } });
const json = (schema: object, description: string) => ({
  description,
  content: { 'application/json': { schema } },
});
const problem = (description: string) => ({
  description,
  content: { 'application/problem+json': { schema: ref('ProblemDetails') } },
});
const errors = {
  '400': problem('INVALID_REQUEST: UUID, DTO, cursor, limit or Idempotency-Key is invalid'),
  '401': problem('IDENTITY_REQUIRED: Gateway authentication required'),
  '405': problem('METHOD_NOT_ALLOWED'),
  '500': problem('INTERNAL_ERROR: unexpected storage failure; retry with the same key'),
  '503': problem('POINTS_UNAVAILABLE or POINT_CHECKOUT_UNAVAILABLE'),
};
const purchase = envelope(ref('PointPurchase'));
const schemas = {
  PointPackage: {
    type: 'object',
    additionalProperties: false,
    required: ['id', 'code', 'name', 'points', 'amountMinor', 'currency'],
    properties: {
      id: uuid,
      code: { type: 'string' },
      name: { type: 'string' },
      points: integer,
      amountMinor: integer,
      currency: { type: 'string', example: 'ARS' },
    },
  },
  PointPurchase: {
    type: 'object',
    additionalProperties: false,
    required: [
      'id',
      'packageId',
      'packageName',
      'points',
      'amountMinor',
      'currency',
      'status',
      'createdAt',
      'expiresAt',
      'creditedAt',
      'reviewRequired',
      'checkout',
    ],
    properties: {
      id: uuid,
      packageId: uuid,
      packageName: { type: 'string' },
      points: integer,
      amountMinor: integer,
      currency: { type: 'string', example: 'ARS' },
      status: { type: 'string', enum: Object.values(PointPurchaseStatus) },
      createdAt: date,
      expiresAt: date,
      creditedAt: nullableDate,
      reviewRequired: {
        type: 'boolean',
        description: 'Manual review needed; never initiate another order to resolve this state',
      },
      checkout: {
        type: 'object',
        nullable: true,
        required: ['status', 'checkoutUrl'],
        additionalProperties: false,
        properties: {
          status: {
            type: 'string',
            enum: Object.values(PointCheckoutStatus),
            description:
              'PREPARED/CREATING: pending; UNCERTAIN: automatic recovery; REVIEW_REQUIRED: manual review. READY does not imply paid.',
          },
          checkoutUrl: {
            type: 'string',
            format: 'uri',
            nullable: true,
            description: 'Only returned while ready, payable, unexpired and not under review',
          },
        },
      },
    },
  },
  PointMovement: {
    type: 'object',
    additionalProperties: false,
    required: [
      'id',
      'type',
      'delta',
      'balanceAfter',
      'version',
      'originType',
      'originId',
      'createdAt',
    ],
    properties: {
      id: uuid,
      type: { type: 'string', enum: Object.values(LedgerEntryType) },
      delta: { type: 'string', pattern: '^-?[0-9]+$', example: '100' },
      balanceAfter: integer,
      version: integer,
      originType: { type: 'string' },
      originId: { type: 'string' },
      createdAt: date,
    },
  },
};
export const publicPointSchemas = {
  ...schemas,
  PointPurchaseListItem: {
    ...schemas.PointPurchase,
    required: [...schemas.PointPurchase.required, 'idempotencyKey'],
    properties: {
      ...schemas.PointPurchase.properties,
      idempotencyKey: {
        type: 'string',
        minLength: 1,
        maxLength: 128,
        description:
          'Original owner-scoped key; use only to retry this exact intention and package',
      },
    },
  },
};
const base = { tags: ['Points'], security: [{ gatewayBearer: [] }] };
export const publicPointPaths = {
  '/billing/point-packages': {
    get: {
      ...base,
      operationId: 'listPointPackages',
      summary: 'List enabled point packages',
      responses: {
        ...errors,
        '200': json(
          envelope({ type: 'array', items: ref('PointPackage') }),
          'Enabled catalog; sorted by code and ID',
        ),
      },
    },
  },
  '/billing/me/point-purchases': {
    get: {
      ...base,
      operationId: 'listOwnPointPurchases',
      summary: 'List own local point purchases, newest first; read-only',
      description:
        'Gateway identity only; userId is not accepted. Keyset pagination by createdAt and id descending. The opaque cursor is bound to the status filter. No fixed cross-page snapshot; concurrent changes appear on refresh. EXPIRED includes pending intentions past expiresAt, without mutating them. Never queries Mercado Pago or reconciles. Includes the original idempotencyKey only for the authenticated owner, to recover an existing intention on another device; never generate a replacement key for a retry.',
      parameters: [
        {
          in: 'query',
          name: 'status',
          schema: { type: 'string', enum: Object.values(PointPurchaseStatus) },
        },
        {
          in: 'query',
          name: 'limit',
          schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
        },
        {
          in: 'query',
          name: 'cursor',
          schema: { type: 'string', maxLength: 256 },
          description: 'Opaque nextCursor from the preceding page, with the same status filter',
        },
      ],
      responses: {
        ...errors,
        '200': json(
          {
            type: 'object',
            required: ['data', 'nextCursor'],
            properties: {
              data: { type: 'array', items: ref('PointPurchaseListItem') },
              nextCursor: { type: 'string', nullable: true },
            },
          },
          'Own purchase snapshots and resumable checkout URLs; Cache-Control: no-store',
        ),
      },
    },
    post: {
      ...base,
      operationId: 'startPointPurchase',
      summary: 'Reserve a purchase and create or recover its checkout',
      description:
        'Requires Gateway JWT. The existing /billing proxy covers this route with a Redis per-user POST rate limit (default 5/minute). Preserve Idempotency-Key and strip spoofed identity headers. Retries use the same key and packageId; different parameters return 409. No payment or point credit is inferred from checkout/redirect. UNCERTAIN recovers the same order; no second order is created.',
      parameters: [
        {
          in: 'header',
          name: 'Idempotency-Key',
          required: true,
          schema: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[a-zA-Z0-9._:-]+$' },
          example: 'points-purchase-001',
        },
      ],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              required: ['packageId'],
              additionalProperties: false,
              properties: { packageId: uuid },
            },
            example: { packageId: '5a608b88-0e4e-4a1c-bd25-690ffd1a6dde' },
          },
        },
      },
      responses: {
        ...errors,
        '200': json(
          purchase,
          'Replayed purchase, ready checkout, terminal failure or review state',
        ),
        '201': json(
          purchase,
          'New purchase; inspect checkout status (READY, REJECTED or REVIEW_REQUIRED)',
        ),
        '202': json(
          purchase,
          'Checkout PREPARED, CREATING or UNCERTAIN; query own purchase, or retry the same key',
        ),
        '404': problem('POINT_PACKAGE_NOT_FOUND: package does not exist or is disabled'),
        '409': problem(
          'IDEMPOTENCY_KEY_REUSED, POINT_PURCHASE_EXPIRED or POINT_PURCHASE_NOT_PAYABLE',
        ),
        '413': problem('PAYLOAD_TOO_LARGE: maximum JSON size 16 KiB'),
        '415': problem('JSON_REQUIRED'),
        '429': problem('Gateway rate limit reached; respect Retry-After and preserve the key'),
      },
    },
  },
  '/billing/me/point-purchases/{purchaseId}': {
    get: {
      ...base,
      operationId: 'getOwnPointPurchase',
      summary: 'Read own local purchase; never calls Mercado Pago or reconciles',
      parameters: [{ in: 'path', name: 'purchaseId', required: true, schema: uuid }],
      responses: {
        ...errors,
        '200': json(
          purchase,
          'Current local purchase snapshot; checkout URL hidden if expired, paid or under review',
        ),
        '404': problem('POINT_PURCHASE_NOT_FOUND: absent or belongs to another user'),
      },
    },
  },
  '/billing/me/wallet': {
    get: {
      ...base,
      operationId: 'getOwnWallet',
      summary: 'Read own materialized point balance without creating a wallet',
      responses: {
        ...errors,
        '200': json(
          envelope({
            type: 'object',
            required: ['balance', 'version'],
            additionalProperties: false,
            properties: { balance: integer, version: integer },
          }),
          'Balance and version as decimal strings; both zero before first movement',
        ),
      },
    },
  },
  '/billing/me/wallet/movements': {
    get: {
      ...base,
      operationId: 'listOwnPointMovements',
      summary: 'Read own append-only ledger in ascending version order',
      description:
        'cursor is the last returned wallet version (exclusive). No offset pagination or in-memory full ledger load. New appends may appear on later pages; no fixed cross-page snapshot. Never accepts userId; internal actor, reason and payment metadata are omitted.',
      parameters: [
        {
          in: 'query',
          name: 'limit',
          schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
          example: 50,
        },
        {
          in: 'query',
          name: 'cursor',
          schema: { type: 'string', pattern: '^[1-9][0-9]{0,18}$' },
          description: 'Exclusive version, max 9223372036854775807',
          example: '1',
        },
      ],
      responses: {
        ...errors,
        '200': json(
          {
            type: 'object',
            required: ['data', 'nextCursor'],
            properties: {
              data: { type: 'array', items: ref('PointMovement') },
              nextCursor: { type: 'string', nullable: true, example: '2' },
            },
          },
          'Page of movements; nextCursor null at the currently known end',
        ),
      },
    },
  },
};
