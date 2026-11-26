import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import 'dotenv/config';

process.env.NODE_ENV = 'development';
process.env.OTP_MODE = 'development';
process.env.DEV_OTP_CODE = '123456';

const { pool } = await import('../src/db.js');
const { normalizePhone } = await import('../src/sms.js');

after(async () => {
  await pool.end();
});

function testPhone() {
  return `078${String(Math.floor(Math.random() * 10_000_000)).padStart(7, '0')}`;
}

async function unusedPort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function waitForApi(child, baseUrl, getOutput) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`OTP test API exited early: ${getOutput()}`);
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`OTP test API did not become ready: ${getOutput()}`);
}

async function postJson(baseUrl, path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  return { response, data: await response.json() };
}

test('owner registration and pharmacy join use stored development OTPs', async () => {
  const port = await unusedPort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const suffix = `${Date.now()}-${randomBytes(4).toString('hex')}`;
  const ownerEmail = `otp-owner-${suffix}@example.test`;
  const joinEmail = `otp-join-${suffix}@example.test`;
  const wrongEmail = `otp-wrong-${suffix}@example.test`;
  const expiredEmail = `otp-expired-${suffix}@example.test`;
  const lockedEmail = `otp-locked-${suffix}@example.test`;
  const ownerPhone = testPhone();
  const wrongPhone = testPhone();
  const expiredPhone = testPhone();
  const lockedPhone = testPhone();
  const joinPhone = testPhone();
  const phones = [ownerPhone, wrongPhone, expiredPhone, lockedPhone, joinPhone].map(normalizePhone);
  const emails = [ownerEmail, joinEmail, wrongEmail, expiredEmail, lockedEmail];
  const pharmacyName = `OTP Integration Pharmacy ${suffix}`;
  let output = '';
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: 'development',
      OTP_MODE: 'development',
      DEV_OTP_CODE: '123456',
      YOOLA_API_KEY: '',
      PORT: String(port)
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', (chunk) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk) => { output += chunk.toString(); });

  try {
    await waitForApi(child, baseUrl, () => output);

    const invalidPhone = await postJson(baseUrl, '/api/auth/send-otp', { phone: 'not-a-phone' });
    assert.equal(invalidPhone.response.status, 422);
    assert.equal(invalidPhone.data.error, 'Invalid phone number.');

    const sent = await postJson(baseUrl, '/api/auth/send-otp', { phone: ownerPhone });
    assert.equal(sent.response.status, 200, JSON.stringify(sent.data));
    assert.equal(sent.data.message, 'Development verification code is ready: 123456. No SMS was sent.');
    const stored = await pool.query(
      'SELECT code, created_at, expires_at, attempt_count FROM otp_codes WHERE phone = $1',
      [normalizePhone(ownerPhone)]
    );
    assert.equal(stored.rows.length, 1);
    assert.equal(stored.rows[0].code, '123456');
    assert.ok(new Date(stored.rows[0].created_at).getTime() <= Date.now());
    assert.ok(new Date(stored.rows[0].expires_at).getTime() > Date.now());
    assert.equal(stored.rows[0].attempt_count, 0);

    const registration = await postJson(baseUrl, '/api/auth/register', {
      ownerName: 'OTP Integration Owner',
      email: ownerEmail,
      password: 'TestPass!23456',
      phone: `+250${ownerPhone.slice(1)}`,
      otp_code: '123456',
      pharmacyName
    });
    assert.equal(registration.response.status, 201, JSON.stringify(registration.data));
    assert.equal(registration.data.user.email, ownerEmail);
    assert.equal(registration.data.user.role, 'OWNER');
    const ownerRecord = await pool.query(
      `SELECT u.id, u.pharmacy_id, p.slug
       FROM users u JOIN pharmacies p ON p.id = u.pharmacy_id
       WHERE u.email = $1`,
      [ownerEmail]
    );
    assert.equal(ownerRecord.rows.length, 1);
    const pharmacySlug = ownerRecord.rows[0].slug;
    assert.equal((await pool.query('SELECT 1 FROM otp_codes WHERE phone = $1', [normalizePhone(ownerPhone)])).rows.length, 0);

    const reused = await postJson(baseUrl, '/api/auth/register', {
      ownerName: 'OTP Integration Owner',
      email: `otp-reuse-${suffix}@example.test`,
      password: 'TestPass!23456',
      phone: ownerPhone,
      otp_code: '123456',
      pharmacyName: `${pharmacyName} Reuse`
    });
    assert.equal(reused.response.status, 400);
    assert.match(reused.data.error, /No active verification code/);

    const wrongSent = await postJson(baseUrl, '/api/auth/send-otp', { phone: wrongPhone });
    assert.equal(wrongSent.response.status, 200);
    const wrong = await postJson(baseUrl, '/api/auth/register', {
      ownerName: 'OTP Wrong Code',
      email: wrongEmail,
      password: 'TestPass!23456',
      phone: wrongPhone,
      otp_code: '654321',
      pharmacyName: `OTP Wrong Pharmacy ${suffix}`
    });
    assert.equal(wrong.response.status, 400);
    assert.equal(wrong.data.error, 'The verification code is incorrect.');

    const expiredSent = await postJson(baseUrl, '/api/auth/send-otp', { phone: expiredPhone });
    assert.equal(expiredSent.response.status, 200);
    await pool.query(
      "UPDATE otp_codes SET expires_at = now() - interval '1 second' WHERE phone = $1",
      [normalizePhone(expiredPhone)]
    );
    const expired = await postJson(baseUrl, '/api/auth/register', {
      ownerName: 'OTP Expired Code',
      email: expiredEmail,
      password: 'TestPass!23456',
      phone: expiredPhone,
      otp_code: '123456',
      pharmacyName: `OTP Expired Pharmacy ${suffix}`
    });
    assert.equal(expired.response.status, 400);
    assert.equal(expired.data.error, 'The verification code expired. Request a new code.');

    const lockedSent = await postJson(baseUrl, '/api/auth/send-otp', { phone: lockedPhone });
    assert.equal(lockedSent.response.status, 200);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const failed = await postJson(baseUrl, '/api/auth/register', {
        ownerName: 'OTP Locked Code',
        email: lockedEmail,
        password: 'TestPass!23456',
        phone: lockedPhone,
        otp_code: '654321',
        pharmacyName: `OTP Locked Pharmacy ${suffix}`
      });
      assert.equal(failed.response.status, 400);
      assert.equal(
        failed.data.error,
        attempt === 4
          ? 'Too many incorrect attempts. Wait 15 minutes, then request a new code.'
          : 'The verification code is incorrect.'
      );
    }
    const lockedResend = await postJson(baseUrl, '/api/auth/send-otp', { phone: lockedPhone });
    assert.equal(lockedResend.response.status, 429);
    assert.equal(
      lockedResend.data.error,
      'Too many incorrect attempts. Wait 15 minutes, then request a new code.'
    );

    const joinSent = await postJson(baseUrl, '/api/auth/send-otp', { phone: joinPhone });
    assert.equal(joinSent.response.status, 200);
    const join = await postJson(baseUrl, '/api/auth/request-join', {
      name: 'OTP Integration Pharmacist',
      email: joinEmail,
      password: 'TestPass!23456',
      phone: joinPhone,
      pharmacy_slug: pharmacySlug,
      requested_role: 'PHARMACIST',
      otp_code: '123456'
    });
    assert.equal(join.response.status, 201, JSON.stringify(join.data));
    assert.equal(join.data.user.email, joinEmail);
    assert.equal(join.data.user.role, 'PHARMACIST');
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      const exited = new Promise((resolve) => child.once('exit', resolve));
      const timedOut = await Promise.race([
        exited.then(() => false),
        new Promise((resolve) => setTimeout(() => resolve(true), 5000))
      ]);
      if (timedOut && child.exitCode === null) {
        child.kill('SIGKILL');
        await exited;
      }
    }

    const createdUsers = await pool.query(
      'SELECT id, pharmacy_id FROM users WHERE email = ANY($1::text[])',
      [emails]
    );
    const userIds = createdUsers.rows.map((row) => row.id);
    const pharmacyIds = [...new Set(createdUsers.rows.map((row) => row.pharmacy_id).filter(Boolean))];
    if (userIds.length) {
      await pool.query(`
        DELETE FROM notifications
        WHERE kind = 'STAFF_JOIN_REQUEST'
          AND entity_type = 'STAFF_JOIN_REQUEST'
          AND entity_id = ANY($1::int[])
          AND user_id = ANY($1::int[])
      `, [userIds]);
    }
    await pool.query(
      `DELETE FROM "session" WHERE sess->'user'->>'email' = ANY($1::text[])`,
      [emails]
    );
    if (userIds.length) {
      await pool.query('DELETE FROM users WHERE id = ANY($1::int[])', [userIds]);
    }
    if (pharmacyIds.length) {
      await pool.query('DELETE FROM pharmacies WHERE id = ANY($1::int[])', [pharmacyIds]);
    }
    await pool.query('DELETE FROM otp_codes WHERE phone = ANY($1::text[])', [phones]);
  }
});

test('production OTP request reports missing SMS configuration without retaining an OTP', async () => {
  const port = await unusedPort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const phone = testPhone();
  const normalizedPhone = normalizePhone(phone);
  let output = '';
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: 'production',
      OTP_MODE: 'sms',
      FRONTEND_ORIGIN: 'https://jm-ph-arma-1.onrender.com',
      YOOLA_API_KEY: '',
      PORT: String(port)
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', (chunk) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk) => { output += chunk.toString(); });

  try {
    await waitForApi(child, baseUrl, () => output);
    const result = await postJson(baseUrl, '/api/auth/send-otp', { phone });
    assert.equal(result.response.status, 503);
    assert.equal(
      result.data.error,
      'Production SMS delivery is not configured. Contact the site administrator.'
    );
    assert.equal(JSON.stringify(result.data).includes('YOOLA_API_KEY'), false);
    assert.equal(
      (await pool.query('SELECT 1 FROM otp_codes WHERE phone = $1', [normalizedPhone])).rows.length,
      0
    );
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      const exited = new Promise((resolve) => child.once('exit', resolve));
      const timedOut = await Promise.race([
        exited.then(() => false),
        new Promise((resolve) => setTimeout(() => resolve(true), 5000))
      ]);
      if (timedOut && child.exitCode === null) {
        child.kill('SIGKILL');
        await exited;
      }
    }
    await pool.query('DELETE FROM otp_codes WHERE phone = $1', [normalizedPhone]);
  }
});
