import {
  subscriptionPaths,
  subscriptionSchemas,
} from '../modules/subscriptions/subscriptions.openapi.js';
import { boostPaths } from '../modules/boosts/boosts.openapi.js';
import { premiumPaths } from '../modules/premium/premium.openapi.js';
import { cancellationPaths } from '../modules/subscriptions/cancellation.openapi.js';
import { pointPaymentPaths } from '../modules/points/payments.openapi.js';
import { publicPointPaths, publicPointSchemas } from '../modules/points/public.openapi.js';
import {
  staffPointPaths,
  staffPointSchemas,
} from '../modules/staff-points/staff-points.openapi.js';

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

const readinessResponses = {
  '200': {
    description: 'PostgreSQL and the infrastructure tables are accessible',
    content: { 'application/json': { schema: healthSchema } },
  },
  '503': {
    description: 'PostgreSQL unavailable, infrastructure tables missing, or readiness timeout',
    content: { 'application/json': { schema: healthSchema } },
  },
  '405': { $ref: '#/components/responses/Problem' },
  '500': { $ref: '#/components/responses/Problem' },
} as const;

export const openApi = {
  openapi: '3.0.3',
  info: {
    title: 'Discordia Billing',
    version: '0.1.0',
    description:
      'Premium catalog, hosted subscriptions, renewal cancellation and dated benefits. Authenticated points catalog, hosted purchases, own wallet/ledger and verified Orders fulfillment; server boost quote (Servers registers boosts and Billing debits their price). Ordinary identity is delegated to Gateway on a private network. Staff adjustments additionally verify signed JWT and current authority through Users. Premium and Points notifications use independent authentication on the public notifications-only listener.',
  },
  paths: {
    ...subscriptionPaths,
    ...premiumPaths,
    ...cancellationPaths,
    ...pointPaymentPaths,
    ...publicPointPaths,
    ...staffPointPaths,
    ...boostPaths,
    '/livez': {
      get: {
        operationId: 'getLiveness',
        summary: 'Process liveness; no PostgreSQL, RabbitMQ or other external checks',
        security: [],
        responses: {
          '200': {
            description: 'The process can handle HTTP requests',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['service', 'status'],
                  properties: {
                    service: { type: 'string', enum: ['discordia-billing'] },
                    status: { type: 'string', enum: ['ok'] },
                  },
                },
              },
            },
          },
          '405': { $ref: '#/components/responses/Problem' },
        },
      },
    },
    '/readyz': {
      get: {
        operationId: 'getReadiness',
        summary: 'Readiness of PostgreSQL and the infrastructure tables, with a bounded timeout',
        description: 'RabbitMQ is not checked: no publisher or consumer is active in this stage.',
        security: [],
        responses: readinessResponses,
      },
    },
    '/health': {
      get: {
        operationId: 'getHealth',
        summary: 'Compatibility alias for /readyz',
        deprecated: true,
        security: [],
        responses: readinessResponses,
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
            description: 'Interactive Swagger UI with locally served assets',
            content: { 'text/html': { schema: { type: 'string' } } },
          },
        },
      },
    },
  },
  components: {
    securitySchemes: {
      staffBearer: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description:
          'Required signed HS256 staff access JWT. Independently verified by Billing; x-user-id/x-user-role never authenticate these endpoints. Current authority and session are verified through Users.',
      },
      gatewayBearer: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description:
          'Validated by Gateway, which injects trusted x-user-id. Never expose Billing directly to the internet.',
      },
    },
    schemas: {
      ...subscriptionSchemas,
      ...publicPointSchemas,
      ...staffPointSchemas,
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
