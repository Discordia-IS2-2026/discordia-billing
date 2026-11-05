const problem = { $ref: '#/components/responses/Problem' };

export const premiumPaths = {
  '/billing/webhooks/mercadopago': {
    post: {
      operationId: 'receiveMercadoPagoNotification',
      summary: 'Durably enqueue a Mercado Pago subscription/payment notification',
      description:
        'Public receiver on the dedicated notifications listener (4061). No JWT. Explicit configuration: official Webhook HMAC manifest, or IPN callback capability + authoritative API verification (IPN has no verifiable MP signature). Never grants benefits from the request body. Delivery is acknowledged only after PostgreSQL persistence. See docs/contracts/premium-payments.md.',
      security: [],
      parameters: [
        {
          name: 'x-signature',
          in: 'header',
          description: 'Webhook mode: ts=...,v1=HMAC-SHA256. Not an IPN signature.',
          schema: { type: 'string' },
        },
        {
          name: 'x-request-id',
          in: 'header',
          description: 'Webhook mode: included in the signed manifest.',
          schema: { type: 'string' },
        },
        {
          name: 'data.id',
          in: 'query',
          description: 'Webhook resource ID, covered by the signature.',
          schema: { type: 'string' },
        },
        {
          name: 'topic',
          in: 'query',
          description: 'Legacy IPN resource topic.',
          schema: {
            type: 'string',
            enum: ['payment', 'subscription_preapproval', 'subscription_authorized_payment'],
          },
        },
        { name: 'id', in: 'query', description: 'IPN resource ID.', schema: { type: 'string' } },
        {
          name: 'token',
          in: 'query',
          description: 'IPN mode only: secret callback capability. Do not log or publish it.',
          schema: { type: 'string', writeOnly: true },
        },
      ],
      requestBody: {
        required: false,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                type: { type: 'string', example: 'subscription_authorized_payment' },
                data: { type: 'object', properties: { id: { type: 'string', example: '123456' } } },
              },
            },
          },
        },
      },
      responses: {
        '200': {
          description:
            'Durably queued/coalesced, or unsupported product ignored. Not payment confirmation.',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['received'],
                properties: { received: { type: 'boolean', enum: [true] } },
              },
            },
          },
        },
        '400': problem,
        '401': problem,
        '405': problem,
        '413': problem,
        '415': problem,
        '500': problem,
      },
    },
  },
  '/billing/me/premium/benefits': {
    get: {
      operationId: 'getCurrentPremiumBenefits',
      summary: 'Current paid Premium coverage for the authenticated user',
      description:
        'Private Gateway-authenticated endpoint. Computed from confirmed dated periods, including expiration even when the worker is stopped. Provider authorization or ACTIVE subscription status alone is insufficient.',
      security: [{ gatewayBearer: [] }],
      responses: {
        '200': {
          description: 'Current coverage; gaps and unpaid renewals grant no benefits.',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['data'],
                properties: {
                  data: {
                    type: 'object',
                    required: ['active', 'validUntil'],
                    properties: {
                      active: { type: 'boolean' },
                      validUntil: { type: 'string', format: 'date-time', nullable: true },
                    },
                  },
                },
              },
            },
          },
        },
        '401': problem,
        '405': problem,
        '503': problem,
        '500': problem,
      },
    },
  },
} as const;
