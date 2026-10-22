export function sessionCookieOptions(nodeEnv = process.env.NODE_ENV) {
  const production = nodeEnv === 'production';
  return {
    httpOnly: true,
    sameSite: production ? 'none' : 'lax',
    secure: production,
    maxAge: 8 * 60 * 60 * 1000
  };
}
