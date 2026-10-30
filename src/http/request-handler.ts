import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import { HttpError } from './errors.js';

export const withHttpHandling = (
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  logger: Logger,
) => {
  return (req: IncomingMessage, res: ServerResponse): void => {
    const requestId = randomUUID();
    res.setHeader('x-request-id', requestId);
    res.setHeader('cache-control', 'no-store');
    void handler(req, res).catch((error: unknown) => {
      // Do not log bodies, headers or raw adapter errors containing credentials/payment data.
      if (!(error instanceof HttpError)) logger.error({ requestId }, 'Unhandled request failure');
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const problem =
        error instanceof HttpError
          ? error
          : new HttpError(
              500,
              'Internal Server Error',
              'INTERNAL_ERROR',
              'An unexpected error occurred',
            );
      for (const [key, value] of Object.entries(problem.headers)) res.setHeader(key, value);
      res.writeHead(problem.status, { 'content-type': 'application/problem+json' });
      res.end(
        JSON.stringify({
          type: 'about:blank',
          title: problem.title,
          status: problem.status,
          detail: problem.message,
          code: problem.code,
          instance: (req.url ?? '/').split('?')[0],
          requestId,
        }),
      );
    });
  };
};
