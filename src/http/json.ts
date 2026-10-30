import type { IncomingMessage, ServerResponse } from 'node:http';
import { BadRequestError, HttpError } from './errors.js';

export const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
  const json = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(json);
};

export const readJson = async (req: IncomingMessage, maxBytes = 16 * 1024): Promise<unknown> => {
  if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
    throw new HttpError(415, 'Unsupported Media Type', 'JSON_REQUIRED', 'Use application/json');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes)
      throw new HttpError(
        413,
        'Content Too Large',
        'PAYLOAD_TOO_LARGE',
        'Request body is too large',
      );
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new BadRequestError('Request body must contain valid JSON');
  }
};
