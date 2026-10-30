const healthSchema = {
  type: 'object',
  required: ['service', 'status', 'checks'],
  properties: {
    service: { type: 'string', enum: ['discordia-billing'] },
    status: { type: 'string', enum: ['ok', 'unavailable'] },
    checks: {
      type: 'object',
      required: ['database'],
      properties: { database: { type: 'string', enum: ['up', 'down'] } },
    },
  },
} as const;

export const openApi = {
  openapi: '3.0.3',
  info: {
    title: 'Discordia Billing',
    version: '0.1.0',
    description:
      'Infrastructure scaffold. Payment, subscription and boost operations are not exposed.',
  },
  paths: {
    '/health': {
      get: {
        operationId: 'getHealth',
        summary: 'Readiness of HTTP and PostgreSQL (not schema migration readiness)',
        security: [],
        responses: {
          '200': {
            description: 'PostgreSQL responds to SELECT 1',
            content: { 'application/json': { schema: healthSchema } },
          },
          '503': {
            description: 'PostgreSQL unavailable or timeout',
            content: { 'application/json': { schema: healthSchema } },
          },
          '405': { $ref: '#/components/responses/Problem' },
          '500': { $ref: '#/components/responses/Problem' },
        },
      },
    },
    '/openapi.json': {
      get: {
        operationId: 'getOpenApi',
        responses: {
          '200': {
            description: 'OpenAPI document',
            content: { 'application/json': { schema: { type: 'object' } } },
          },
        },
      },
    },
    '/docs': {
      get: {
        operationId: 'getDocs',
        responses: {
          '200': {
            description: 'Documentation entry page',
            content: { 'text/html': { schema: { type: 'string' } } },
          },
        },
      },
    },
  },
  components: {
    schemas: {
      ProblemDetails: {
        type: 'object',
        required: ['type', 'title', 'status', 'detail', 'code', 'instance', 'requestId'],
        properties: {
          type: { type: 'string', enum: ['about:blank'] },
          title: { type: 'string' },
          status: { type: 'integer' },
          detail: { type: 'string' },
          code: { type: 'string' },
          instance: { type: 'string' },
          requestId: { type: 'string', format: 'uuid' },
        },
      },
    },
    responses: {
      Problem: {
        description: 'Problem Details; stable code, no internal error details',
        content: {
          'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } },
        },
      },
    },
  },
} as const;
