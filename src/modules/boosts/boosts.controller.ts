import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { BadRequestError, HttpError } from '../../http/errors.js';
import { getUserId } from '../../http/identity.js';
import { readJson, sendJson } from '../../http/json.js';
import { WalletError } from '../wallet/wallet.errors.js';
import type { BoostsService } from './boosts.service.js';

export const boostQuotePath = '/billing/me/boost-quote';
export const boostChargesPath = '/internal/boosts/charges';
export const isBoostsPath = (path: string) => path === boostQuotePath || path === boostChargesPath;

export type BoostsApi = Pick<BoostsService, 'quote' | 'charge'>;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const methodNotAllowed = (method: string) =>
  new HttpError(405, 'Method Not Allowed', 'METHOD_NOT_ALLOWED', `Use ${method}`, {
    Allow: method,
  });

const sameToken = (expected: string, received: unknown) => {
  if (typeof received !== 'string') return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  return a.length === b.length && timingSafeEqual(a, b);
};

const parseCharge = (body: unknown) => {
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).some((key) => !['userId', 'boostId'].includes(key))
  )
    throw new BadRequestError('Provide userId and boostId only');
  const { userId, boostId } = body as Record<string, unknown>;
  if (typeof userId !== 'string' || !uuid.test(userId))
    throw new BadRequestError('userId must be a UUID');
  if (typeof boostId !== 'string' || !uuid.test(boostId))
    throw new BadRequestError('boostId must be a UUID');
  return { userId: userId.toLowerCase(), boostId: boostId.toLowerCase() };
};

/**
 * - `GET /billing/me/boost-quote`: precio de un boost y cuánto le falta al actor.
 * - `POST /internal/boosts/charges`: solo para servers (Gateway no publica /internal).
 *   Con INTERNAL_SERVICE_TOKEN configurado exige x-internal-token.
 */
export class BoostsController {
  constructor(
    private readonly service: BoostsApi,
    private readonly internalToken: string | undefined,
  ) {}

  async handle(req: IncomingMessage, res: ServerResponse, path: string) {
    if (path === boostQuotePath) {
      const actor = getUserId(req.headers).toLowerCase();
      if (req.method !== 'GET') throw methodNotAllowed('GET');
      const quote = await this.service.quote(actor);
      sendJson(res, 200, {
        data: {
          pricePoints: String(quote.pricePoints),
          balance: String(quote.balance),
          missingPoints: String(quote.missingPoints),
        },
      });
      return;
    }
    if (this.internalToken && !sameToken(this.internalToken, req.headers['x-internal-token']))
      throw new HttpError(
        401,
        'Unauthorized',
        'INTERNAL_TOKEN_REQUIRED',
        'A valid x-internal-token is required',
      );
    if (req.method !== 'POST') throw methodNotAllowed('POST');
    const input = parseCharge(await readJson(req));
    let result;
    try {
      result = await this.service.charge(input);
    } catch (error) {
      if (error instanceof WalletError && error.code === 'WALLET_MOVEMENT_CONFLICT')
        throw new HttpError(
          409,
          'Conflict',
          'BOOST_CHARGE_CONFLICT',
          'The boost was already charged with different parameters',
        );
      throw error;
    }
    if (result.status === 'insufficient') {
      sendJson(res, 409, {
        code: 'BOOST_INSUFFICIENT_POINTS',
        pricePoints: String(result.pricePoints),
        balance: String(result.balance),
        missingPoints: String(result.missingPoints),
      });
      return;
    }
    sendJson(res, result.replayed ? 200 : 201, {
      data: {
        boostId: input.boostId,
        pricePoints: String(result.pricePoints),
        balanceAfter: String(result.balanceAfter),
        replayed: result.replayed,
      },
    });
  }
}
