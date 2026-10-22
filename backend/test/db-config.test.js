import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

test('rejects SQLite file URLs with a clear PostgreSQL configuration error', () => {
  const result = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    "await import('./src/db.js')"
  ], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: 'file:./dev.db', PGPASSWORD: '' }
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /DATABASE_URL must use PostgreSQL/);
});

test('rejects PostgreSQL URLs without a password before connecting', () => {
  const result = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    "await import('./src/db.js')"
  ], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: 'postgresql://mediflow@127.0.0.1:5432/mediflow', PGPASSWORD: '' }
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /DATABASE_URL is missing a password/);
});

test('accepts a PostgreSQL URL with a configured password', () => {
  const result = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    "await import('./src/db.js')"
  ], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: {
      ...process.env,
      DATABASE_URL: 'postgresql://mediflow:test-password@127.0.0.1:5432/mediflow',
      PGPASSWORD: ''
    }
  });

  assert.equal(result.status, 0, result.stderr);
});
