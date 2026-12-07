export const pointPaymentPaths = {
  '/billing/webhooks/mercadopago/points': {
    post: {
      operationId: 'receivePointOrderNotification',
      summary:
        'Durably receive signed Orders notifications from the independent Points application',
      description:
        'Public notifications-only listener 4061. No JWT. HMAC uses MERCADOPAGO_POINTS_NOTIFICATIONS_SECRET, query data.id, X-Request-Id and timestamp (5-minute tolerance). Body is never financial proof. ACK after inbox commit; workers GET /v1/orders/{id} and verify seller, application, environment and commercial snapshot before atomic credit. Premium uses a separate path and secret. Duplicate notices are safe.',
      security: [],
      parameters: [
        {
          in: 'query',
          name: 'data.id',
          required: true,
          schema: { type: 'string', maxLength: 128, pattern: '^[A-Za-z0-9-]+$' },
        },
        { in: 'query', name: 'type', required: true, schema: { type: 'string', enum: ['order'] } },
        { in: 'header', name: 'X-Signature', required: true, schema: { type: 'string' } },
        { in: 'header', name: 'X-Request-Id', required: true, schema: { type: 'string' } },
      ],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                type: { type: 'string', enum: ['order'] },
                data: { type: 'object', properties: { id: { type: 'string' } } },
              },
            },
          },
        },
      },
      responses: {
        '200': { description: 'Notification persisted; NOT a confirmation of credit' },
        '400': { $ref: '#/components/responses/Problem' },
        '401': { $ref: '#/components/responses/Problem' },
        '405': { $ref: '#/components/responses/Problem' },
        '413': { $ref: '#/components/responses/Problem' },
        '500': { $ref: '#/components/responses/Problem' },
      },
    },
  },
} as const;
