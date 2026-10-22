import test from 'node:test';
import assert from 'node:assert/strict';
import { sessionCookieOptions } from '../src/session-config.js';

test('uses browser-compatible cookies in local development', () => {
  assert.deepEqual(sessionCookieOptions('development'), {
    httpOnly: true,
    sameSite: 'lax',
    secure: false,
    maxAge: 8 * 60 * 60 * 1000
  });
});

test('keeps secure cross-site cookies for production deployments', () => {
  assert.deepEqual(sessionCookieOptions('production'), {
    httpOnly: true,
    sameSite: 'none',
    secure: true,
    maxAge: 8 * 60 * 60 * 1000
  });
});

test('uses local-development cookie policy when NODE_ENV is not set', () => {
  assert.equal(sessionCookieOptions(undefined).secure, false);
});
