const integer = { type: 'string', pattern: '^[0-9]+$', example: '100' };
const problem = (description: string) => ({
  description,
  content: {
    'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } },
  },
});

/** Solo la ruta pública: el cobro (/internal/boosts/charges) no pasa por Gateway. */
export const boostPaths = {
  '/billing/me/boost-quote': {
    get: {
      tags: ['Boosts'],
      security: [{ gatewayBearer: [] }],
      operationId: 'getBoostQuote',
      summary: 'Price of one server boost and the points the actor is missing to buy it',
      description:
        'Read only. Servers registers the boost and asks Billing to debit the price (BOOST_PURCHASE). Withdrawing a boost never refunds points.',
      responses: {
        '200': {
          description: 'Current price and balance',
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['data'],
                properties: {
                  data: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['pricePoints', 'balance', 'missingPoints'],
                    properties: {
                      pricePoints: integer,
                      balance: integer,
                      missingPoints: { ...integer, example: '0' },
                    },
                  },
                },
              },
            },
          },
        },
        '401': problem('IDENTITY_REQUIRED: Gateway authentication required'),
        '405': problem('METHOD_NOT_ALLOWED'),
        '503': problem('BOOSTS_UNAVAILABLE'),
      },
    },
  },
};
