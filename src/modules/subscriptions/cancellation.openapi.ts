const problem = { $ref: '#/components/responses/Problem' };
export const cancellationSchema = {
  type: 'object',
  nullable: true,
  required: ['id', 'status', 'requestedAt', 'confirmedAt', 'lastErrorCode'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    status: {
      type: 'string',
      enum: ['PENDING_VERIFICATION', 'CONFIRMED', 'FAILED', 'REVIEW_REQUIRED'],
    },
    requestedAt: { type: 'string', format: 'date-time' },
    confirmedAt: { type: 'string', format: 'date-time', nullable: true },
    lastErrorCode: { type: 'string', nullable: true },
  },
};
export const renewalSchema = { type: 'string', enum: ['ENABLED', 'PAUSED', 'CANCELED', 'UNKNOWN'] };
const response = (description: string) => ({
  description,
  content: {
    'application/json': {
      schema: {
        type: 'object',
        required: ['data'],
        properties: {
          data: {
            type: 'object',
            required: [
              'subscriptionId',
              'renewalStatus',
              'cancellation',
              'premiumActive',
              'validUntil',
            ],
            properties: {
              subscriptionId: { type: 'string', format: 'uuid' },
              renewalStatus: renewalSchema,
              cancellation: { ...cancellationSchema, nullable: false },
              premiumActive: { type: 'boolean' },
              validUntil: { type: 'string', format: 'date-time', nullable: true },
            },
          },
        },
      },
    },
  },
});
export const cancellationPaths = {
  '/billing/me/premium/subscription/cancel': {
    post: {
      operationId: 'cancelMyPremiumRenewal',
      security: [{ gatewayBearer: [] }],
      summary: 'Cancel the authenticated actor’s Premium renewal, preserving paid coverage',
      description:
        'Synchronous verified Mercado Pago cancellation. The intention is persisted before external calls. Same-key requests remain bound to the original subscription; concurrent requests share an operation. A 202 is NOT confirmation. GET /billing/me/premium/subscription exposes cancellation status. No refund and no reversal of an in-flight charge. Renewals, operation status and dated benefits are independent.',
      parameters: [
        {
          in: 'header',
          name: 'Idempotency-Key',
          required: true,
          schema: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[a-zA-Z0-9._:-]+$' },
        },
      ],
      requestBody: {
        required: false,
        content: {
          'application/json': {
            schema: { type: 'object', additionalProperties: false },
            example: {},
          },
        },
      },
      responses: {
        '200': response(
          'Cancellation confirmed by an authoritative provider read and persisted locally, or replay of an already confirmed operation',
        ),
        '202': response(
          'PENDING_VERIFICATION or REVIEW_REQUIRED; cancellation is not yet confirmed. Paid benefits remain based on confirmed periods.',
        ),
        '400': problem,
        '401': problem,
        '404': problem,
        '405': problem,
        '409': problem,
        '413': problem,
        '415': problem,
        '502': problem,
        '503': problem,
        '500': problem,
      },
    },
  },
};
