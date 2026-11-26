import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createCorsMiddleware, getAllowedOrigins } from '../src/cors-config.js';

const productionOrigin = 'https://jm-ph-arma-1.onrender.com';

test('requires explicitly configured HTTPS origins in production and normalizes separators', () => {
  assert.throws(
    () => getAllowedOrigins({ NODE_ENV: 'production' }),
    /FRONTEND_ORIGIN must be explicitly configured/
  );
  assert.throws(
    () => getAllowedOrigins({
      NODE_ENV: 'production',
      FRONTEND_ORIGIN: 'http://jm-ph-arma-1.onrender.com'
    }),
    /valid HTTPS origins/
  );

  const allowed = getAllowedOrigins({
    NODE_ENV: 'production',
    FRONTEND_ORIGIN: ` ${productionOrigin}/ , https://admin.jm-pharma.example `
  });
  assert.deepEqual([...allowed], [
    productionOrigin,
    'https://admin.jm-pharma.example'
  ]);
  assert.equal(allowed.has('https://jm-ph-arma-1.onrender.com/'), false);
});

test('allows trusted requests and preflights, and rejects untrusted origins', async (context) => {
  const app = express();
  app.use(createCorsMiddleware({
    NODE_ENV: 'production',
    FRONTEND_ORIGIN: `${productionOrigin}/`
  }));
  app.post('/api/auth/send-otp', (_req, res) => res.json({ ok: true }));
  app.use((err, _req, res, next) => {
    if (err.code === 'CORS_ORIGIN_DENIED') {
      return res.status(403).json({ error: 'This website is not allowed to access the API.' });
    }
    return next(err);
  });

  const server = app.listen(0, '127.0.0.1');
  context.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const preflight = await fetch(`${baseUrl}/api/auth/send-otp`, {
    method: 'OPTIONS',
    headers: {
      Origin: productionOrigin,
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type'
    }
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), productionOrigin);
  assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true');
  assert.match(preflight.headers.get('access-control-allow-methods'), /POST/);
  assert.match(preflight.headers.get('access-control-allow-headers'), /Content-Type/i);

  const request = await fetch(`${baseUrl}/api/auth/send-otp`, {
    method: 'POST',
    headers: {
      Origin: productionOrigin,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ phone: '0788123456' })
  });
  assert.equal(request.status, 200);
  assert.equal(request.headers.get('access-control-allow-origin'), productionOrigin);
  assert.equal(request.headers.get('access-control-allow-credentials'), 'true');

  const rejected = await fetch(`${baseUrl}/api/auth/send-otp`, {
    method: 'OPTIONS',
    headers: {
      Origin: 'https://untrusted.example',
      'Access-Control-Request-Method': 'POST'
    }
  });
  assert.equal(rejected.status, 403);
  assert.equal(rejected.headers.get('access-control-allow-origin'), null);
  assert.deepEqual(await rejected.json(), {
    error: 'This website is not allowed to access the API.'
  });

  const rejectedRequest = await fetch(`${baseUrl}/api/auth/send-otp`, {
    method: 'POST',
    headers: {
      Origin: 'https://untrusted.example',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ phone: '0788123456' })
  });
  assert.equal(rejectedRequest.status, 403);
  assert.equal(rejectedRequest.headers.get('access-control-allow-origin'), null);
});
