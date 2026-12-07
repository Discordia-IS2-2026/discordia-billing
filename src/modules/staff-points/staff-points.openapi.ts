const target = {
  name: 'userId',
  in: 'path',
  required: true,
  schema: { type: 'string', format: 'uuid' },
} as const;
const error = { $ref: '#/components/responses/Problem' };
const responses = {
  '400': error,
  '401': error,
  '403': error,
  '404': error,
  '409': error,
  '429': error,
  '503': error,
  '500': error,
};
const json = (schema: unknown) => ({ 'application/json': { schema } });
const points = {
  type: 'string',
  pattern: '^-?[0-9]+$',
  description: 'Integer points, never money or a floating-point JSON number',
};
export const staffPointSchemas = {
  StaffPointAdjustment: {
    type: 'object',
    additionalProperties: false,
    required: ['delta', 'reason'],
    properties: {
      delta: {
        type: 'string',
        pattern: '^-?[1-9][0-9]{0,18}$',
        example: '-100',
        description: 'Nonzero signed integer; absolute configured limit defaults to 50000 points',
      },
      reason: {
        type: 'string',
        minLength: 1,
        maxLength: 500,
        example: 'Correction of an administrative error',
      },
    },
  },
  StaffAdjustmentResult: {
    type: 'object',
    required: ['data'],
    properties: {
      data: {
        type: 'object',
        required: [
          'operationId',
          'movementId',
          'userId',
          'actorId',
          'type',
          'delta',
          'reason',
          'balanceAfter',
          'walletVersionAfter',
          'createdAt',
          'balanceKind',
        ],
        properties: {
          operationId: { type: 'string', format: 'uuid' },
          movementId: { type: 'string', format: 'uuid' },
          userId: { type: 'string', format: 'uuid' },
          actorId: { type: 'string', format: 'uuid' },
          type: { type: 'string', enum: ['COMPENSATION'] },
          delta: points,
          reason: { type: 'string' },
          balanceAfter: {
            ...points,
            description:
              'Historical balance immediately after this movement, NOT the current wallet balance',
          },
          walletVersionAfter: points,
          createdAt: { type: 'string', format: 'date-time' },
          balanceKind: { type: 'string', enum: ['AFTER_MOVEMENT'] },
        },
      },
    },
  },
  StaffWallet: {
    type: 'object',
    required: ['data'],
    properties: {
      data: {
        type: 'object',
        required: ['userId', 'balance', 'version'],
        properties: {
          userId: { type: 'string', format: 'uuid' },
          balance: points,
          version: points,
        },
      },
    },
  },
  StaffMovements: {
    type: 'object',
    required: ['data', 'nextCursor'],
    properties: {
      nextCursor: { type: 'string', nullable: true },
      data: {
        type: 'array',
        items: {
          type: 'object',
          required: [
            'id',
            'type',
            'delta',
            'balanceAfter',
            'version',
            'originType',
            'originId',
            'actorId',
            'reason',
            'createdAt',
          ],
          properties: {
            id: { type: 'string', format: 'uuid' },
            type: { type: 'string' },
            delta: points,
            balanceAfter: points,
            version: points,
            originType: { type: 'string' },
            originId: { type: 'string' },
            actorId: { type: 'string', format: 'uuid', nullable: true },
            reason: { type: 'string', nullable: true },
            createdAt: { type: 'string', format: 'date-time' },
          },
        },
      },
    },
  },
} as const;
const security = [{ staffBearer: [] }];
export const staffPointPaths = {
  '/billing/staff/users/{userId}/wallet': {
    get: {
      operationId: 'getStaffUserWallet',
      summary: 'Global staff: read current recipient balance; does not create a wallet',
      security,
      parameters: [target],
      responses: {
        ...responses,
        '200': {
          description: 'Current balance and version',
          content: json({ $ref: '#/components/schemas/StaffWallet' }),
        },
      },
    },
  },
  '/billing/staff/users/{userId}/wallet/movements': {
    get: {
      operationId: 'getStaffUserMovements',
      summary: 'Global staff: audit movements including actor and reason',
      security,
      parameters: [
        target,
        { name: 'cursor', in: 'query', schema: { type: 'string', pattern: '^(0|[1-9][0-9]*)$' } },
        {
          name: 'limit',
          in: 'query',
          schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
        },
      ],
      responses: {
        ...responses,
        '200': {
          description: 'Ascending wallet-version cursor; null when exhausted',
          content: json({ $ref: '#/components/schemas/StaffMovements' }),
        },
      },
    },
  },
  '/billing/staff/users/{userId}/point-adjustments': {
    post: {
      operationId: 'adjustStaffUserPoints',
      summary: 'Global staff: idempotent COMPENSATION, never a self-adjustment',
      description:
        'Billing verifies JWT and current authority/recipient via Users. Suspended recipients and other staff are allowed. Definitive business rejections close the key; a new operation requires a new key. Replay returns the original historical result, not the current balance. Gateway must enforce staff, fail-closed revocation and a separate distributed rate limit; 429/503 are not retried automatically.',
      security,
      parameters: [
        target,
        {
          name: 'Idempotency-Key',
          in: 'header',
          required: true,
          schema: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[a-zA-Z0-9._:-]+$' },
        },
      ],
      requestBody: {
        required: true,
        content: json({ $ref: '#/components/schemas/StaffPointAdjustment' }),
      },
      responses: {
        ...responses,
        '201': {
          description: 'Atomic movement + balance + durable HTTP result, including replay',
          headers: {
            'Idempotency-Replayed': { schema: { type: 'string', enum: ['true', 'false'] } },
          },
          content: json({ $ref: '#/components/schemas/StaffAdjustmentResult' }),
        },
      },
    },
  },
} as const;
