import { PremiumSubscriptionStatus } from '../../generated/prisma/enums.js';
import { cancellationSchema, renewalSchema } from './cancellation.openapi.js';

const problem = { $ref: '#/components/responses/Problem' };
const describedProblem = (description: string) => ({
  description,
  content: {
    'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } },
  },
});
const auth = [{ gatewayBearer: [] }];
const plan = {
  type: 'object',
  required: ['id', 'code', 'name', 'amountMinor', 'currency', 'frequency', 'interval'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    code: { type: 'string' },
    name: { type: 'string' },
    amountMinor: {
      type: 'string',
      pattern: '^[0-9]+$',
      example: '999999',
      description: 'Integer minor currency units, encoded as a decimal string',
    },
    currency: { type: 'string', example: 'ARS' },
    frequency: { type: 'integer', minimum: 1 },
    interval: { type: 'string', enum: ['MONTHS', 'DAYS'] },
  },
};
const subscription = {
  type: 'object',
  required: [
    'id',
    'planId',
    'status',
    'providerStatus',
    'checkoutUrl',
    'amountMinor',
    'currency',
    'frequency',
    'interval',
    'lastErrorCode',
    'createdAt',
  ],
  properties: {
    id: {
      type: 'string',
      format: 'uuid',
      description: 'Local ID used as Mercado Pago external_reference',
    },
    planId: { type: 'string', format: 'uuid' },
    status: {
      type: 'string',
      enum: Object.values(PremiumSubscriptionStatus),
      description:
        'Checkout/authorization stays PENDING. ACTIVE records a paid subscription, but current benefits require dated paid coverage from GET /billing/me/premium/benefits.',
    },
    providerStatus: { type: 'string', nullable: true },
    checkoutUrl: { type: 'string', nullable: true, format: 'uri' },
    amountMinor: { type: 'string', pattern: '^[0-9]+$' },
    currency: { type: 'string' },
    frequency: { type: 'integer' },
    interval: { type: 'string', enum: ['MONTHS', 'DAYS'] },
    lastErrorCode: { type: 'string', nullable: true },
    createdAt: { type: 'string', format: 'date-time' },
    cancellation: cancellationSchema,
    renewalStatus: renewalSchema,
  },
};
const response = (description: string) => ({
  description,
  content: {
    'application/json': {
      schema: {
        type: 'object',
        required: ['data'],
        properties: { data: { $ref: '#/components/schemas/PremiumSubscription' } },
      },
    },
  },
});

export const subscriptionSchemas = { SubscriptionPlan: plan, PremiumSubscription: subscription };

export const subscriptionPaths = {
  '/billing/plans': {
    get: {
      operationId: 'listSubscriptionPlans',
      security: auth,
      summary: 'List enabled local plans; does not call Mercado Pago',
      responses: {
        '200': {
          description: 'Enabled plans',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['data'],
                properties: {
                  data: { type: 'array', items: { $ref: '#/components/schemas/SubscriptionPlan' } },
                },
              },
            },
          },
        },
        '401': problem,
        '405': problem,
        '503': problem,
      },
    },
  },
  '/billing/me/premium/subscription': {
    get: {
      operationId: 'getMyPremiumSubscription',
      security: auth,
      summary:
        'Get the actor’s open subscription, or latest historical attempt; never another user’s',
      responses: {
        '200': {
          description: 'Current state or null',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['data'],
                properties: { data: { ...subscription, nullable: true } },
              },
            },
          },
        },
        '401': problem,
        '405': problem,
        '503': problem,
      },
    },
  },
  '/billing/me/premium/subscriptions': {
    post: {
      operationId: 'startPremiumSubscription',
      security: auth,
      summary:
        'Reserve a local attempt and create one individual pending subscription without an associated MP plan',
      description:
        'Never send card data, a userId, price or provider plan ID. Reuse the same key/body for retries. 202 represents an in-progress or uncertain operation, not a completed checkout. An uncertain result is never automatically recreated.',
      parameters: [
        {
          in: 'header',
          name: 'Idempotency-Key',
          required: true,
          schema: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[a-zA-Z0-9._:-]+$' },
        },
      ],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              additionalProperties: false,
              required: ['planId', 'payerEmail'],
              properties: {
                planId: { type: 'string', format: 'uuid' },
                payerEmail: { type: 'string', format: 'email', maxLength: 254 },
              },
            },
          },
        },
      },
      responses: {
        '201': response(
          'Checkout confirmed locally, or exact replay of the stored response. Premium remains inactive.',
        ),
        '202': response(
          'CREATING or RECONCILIATION_REQUIRED. Inspect current state; do not create another attempt.',
        ),
        '400': problem,
        '401': problem,
        '404': problem,
        '405': problem,
        '409': describedProblem('IDEMPOTENCY_KEY_REUSED or PREMIUM_SUBSCRIPTION_EXISTS'),
        '413': problem,
        '415': problem,
        '502': describedProblem('PROVIDER_REQUEST_REJECTED; the attempt was definitively rejected'),
        '503': describedProblem(
          'PAYMENT_PROVIDER_UNAVAILABLE, BILLING_UNAVAILABLE or SUBSCRIPTION_CONFIRMATION_PENDING',
        ),
      },
    },
  },
};
