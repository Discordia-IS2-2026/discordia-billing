import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { HttpError } from '../http/errors.js';
import { sendJson } from '../http/json.js';
import { openApi } from './openapi.js';

const require = createRequire(import.meta.url);
const assets = new Map([
  ['/docs/swagger-ui.css', { file: 'swagger-ui.css', type: 'text/css; charset=utf-8' }],
  [
    '/docs/swagger-ui-bundle.js',
    { file: 'swagger-ui-bundle.js', type: 'text/javascript; charset=utf-8' },
  ],
]);

const html = `<!doctype html>
<html lang="es">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Discordia Billing — Swagger UI</title><link rel="stylesheet" href="/docs/swagger-ui.css"></head>
<body>
<aside style="font-family:Arial,sans-serif;padding:16px;background:#f4f5f7">
<a href="/openapi.json">OpenAPI JSON</a>
<div id="local-identity" hidden>
<label for="local-user-id">Usuario local (UUID, solo pruebas directas sin Gateway)</label>
<input id="local-user-id" type="text" autocomplete="off" spellcheck="false" aria-describedby="identity-help" placeholder="UUID de usuario" style="width:320px;max-width:100%;margin:8px">
<p id="identity-help">Se enviará como x-user-id únicamente a las rutas de Billing de este origen. No autentica una cuenta real ni se guarda. Con Gateway, usá Authorize con tu JWT.</p>
</div></aside>
<div id="swagger-ui"></div>
<script src="/docs/swagger-ui-bundle.js"></script>
<script src="/docs/swagger-initializer.js"></script>
</body></html>`;

const initializer = String.raw`window.onload = function () {
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);
  const panel = document.getElementById('local-identity');
  const input = document.getElementById('local-user-id');
  panel.hidden = !local;
  window.ui = SwaggerUIBundle({
    url: '/openapi.json', dom_id: '#swagger-ui', deepLinking: true,
    validatorUrl: null, persistAuthorization: false, queryConfigEnabled: false,
    requestInterceptor: function (request) {
      const id = input.value.trim();
      if (!local || !id) return request;
      const target = new URL(request.url, window.location.href);
      if (target.origin !== window.location.origin || !target.pathname.startsWith('/billing/')) return request;
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
        throw new Error('Ingresá un UUID válido en Usuario local o dejalo vacío para usar Gateway.');
      }
      request.headers = request.headers || {};
      request.headers['x-user-id'] = id;
      return request;
    }
  });
};`;

export const serveDocs = async (
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
): Promise<boolean> => {
  const asset = assets.get(pathname);
  if (
    !['/docs', '/docs/', '/openapi.json', '/docs/swagger-initializer.js'].includes(pathname) &&
    !asset
  )
    return false;
  if (req.method !== 'GET' && req.method !== 'HEAD')
    throw new HttpError(405, 'Method Not Allowed', 'METHOD_NOT_ALLOWED', 'Use GET or HEAD', {
      Allow: 'GET, HEAD',
    });
  res.setHeader('x-content-type-options', 'nosniff');
  if (pathname === '/openapi.json') sendJson(res, 200, openApi);
  else if (asset) {
    // Serve only named package files, never a user-controlled filesystem path.
    const body = await readFile(require.resolve(`swagger-ui-dist/${asset.file}`));
    res.writeHead(200, { 'content-type': asset.type });
    res.end(req.method === 'HEAD' ? undefined : body);
  } else if (pathname === '/docs/swagger-initializer.js') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
    res.end(req.method === 'HEAD' ? undefined : initializer);
  } else {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy':
        "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    });
    res.end(req.method === 'HEAD' ? undefined : html);
  }
  return true;
};
