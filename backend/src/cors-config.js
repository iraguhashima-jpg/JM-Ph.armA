import cors from 'cors';

const DEVELOPMENT_ORIGINS = [
  'http://127.0.0.1:5173',
  'http://localhost:5173'
];

function normalizeConfiguredOrigin(value, production) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('FRONTEND_ORIGIN must contain comma-separated frontend origins.');
  }

  if (!['http:', 'https:'].includes(url.protocol) ||
      url.username || url.password ||
      (url.pathname !== '/' && url.pathname !== '') ||
      url.search || url.hash ||
      (production && url.protocol !== 'https:')) {
    throw new Error('FRONTEND_ORIGIN must contain valid HTTPS origins without paths in production.');
  }

  return url.origin;
}

export function getAllowedOrigins(env = process.env) {
  const production = env.NODE_ENV?.trim().toLowerCase() === 'production';
  const configured = env.FRONTEND_ORIGIN?.split(',').map((origin) => origin.trim()).filter(Boolean) || [];

  if (production && configured.length === 0) {
    throw new Error('FRONTEND_ORIGIN must be explicitly configured in production.');
  }

  const origins = configured.length ? configured : DEVELOPMENT_ORIGINS;
  return new Set(origins.map((origin) => normalizeConfiguredOrigin(origin, production)));
}

export function createCorsMiddleware(env = process.env) {
  const allowedOrigins = getAllowedOrigins(env);
  return cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.has(origin)) return callback(null, true);
      const error = new Error('Origin is not allowed by CORS.');
      error.code = 'CORS_ORIGIN_DENIED';
      return callback(error);
    },
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    maxAge: 600,
    optionsSuccessStatus: 204
  });
}
