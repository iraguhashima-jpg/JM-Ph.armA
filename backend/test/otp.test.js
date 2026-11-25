import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

process.env.NODE_ENV = 'development';
process.env.OTP_MODE = 'development';
process.env.DEV_OTP_CODE = '123456';
process.env.YOOLA_API_KEY = 'local-otp-test-key';
process.env.YOOLA_SENDER = 'JM_TEST';

const { pool } = await import('../src/db.js');
const { sendOtp, verifyOtp, verifyOtpDetailed } = await import('../src/otp.js');

after(async () => {
  await pool.end();
});

function createTestPhone() {
  return `+25078${String(Math.floor(Math.random() * 10_000_000)).padStart(7, '0')}`;
}

async function removeOtp(phone) {
  await pool.query('DELETE FROM otp_codes WHERE phone = $1', [phone]);
}

test('development OTP accepts 123456, rejects incorrect codes, and does not send SMS', async () => {
  const phone = createTestPhone();
  const originalFetch = globalThis.fetch;
  let smsCalls = 0;
  globalThis.fetch = async () => {
    smsCalls += 1;
    throw new Error('Development OTP must not call the SMS provider.');
  };

  try {
    const delivery = await sendOtp(phone);
    const saved = await pool.query(
      'SELECT code, created_at, expires_at, attempt_count, locked_until FROM otp_codes WHERE phone = $1',
      [phone]
    );
    assert.deepEqual(delivery, { phone, mode: 'development' });
    assert.equal(saved.rows[0].code, '123456');
    assert.ok(new Date(saved.rows[0].created_at).getTime() <= Date.now());
    assert.ok(new Date(saved.rows[0].expires_at).getTime() > Date.now());
    assert.equal(saved.rows[0].attempt_count, 0);
    assert.equal(saved.rows[0].locked_until, null);
    assert.equal(smsCalls, 0);

    assert.equal(await verifyOtp(phone, '654321'), false);
    assert.equal(await verifyOtp(phone, '123456'), true);
    assert.equal(await verifyOtp(phone, '123456'), false);
  } finally {
    globalThis.fetch = originalFetch;
    await removeOtp(phone);
  }
});

test('OTP expires and locks after five incorrect verification attempts', async () => {
  const lockedPhone = createTestPhone();
  const expiredPhone = createTestPhone();
  try {
    await sendOtp(lockedPhone);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      assert.equal(await verifyOtp(lockedPhone, '000000'), false);
    }
    const locked = await pool.query(
      'SELECT attempt_count, locked_until FROM otp_codes WHERE phone = $1',
      [lockedPhone]
    );
    assert.equal(locked.rows[0].attempt_count, 5);
    assert.ok(new Date(locked.rows[0].locked_until).getTime() > Date.now());
    assert.deepEqual(await verifyOtpDetailed(lockedPhone, '123456'), {
      verified: false,
      reason: 'locked'
    });
    await assert.rejects(sendOtp(lockedPhone), { code: 'OTP_LOCKED' });

    await sendOtp(expiredPhone);
    await pool.query(
      "UPDATE otp_codes SET expires_at = now() - interval '1 second' WHERE phone = $1",
      [expiredPhone]
    );
    assert.deepEqual(await verifyOtpDetailed(expiredPhone, '123456'), {
      verified: false,
      reason: 'expired'
    });
  } finally {
    await removeOtp(lockedPhone);
    await removeOtp(expiredPhone);
  }
});

test('resending an OTP refreshes its lifetime and resets prior attempts', async () => {
  const phone = createTestPhone();
  try {
    await sendOtp(phone);
    await pool.query(`
      UPDATE otp_codes
      SET created_at = now() - interval '1 hour',
          attempt_count = 3,
          locked_until = now() - interval '1 second'
      WHERE phone = $1
    `, [phone]);

    await sendOtp(phone);

    const { rows } = await pool.query(
      'SELECT created_at, expires_at, attempt_count, locked_until FROM otp_codes WHERE phone = $1',
      [phone]
    );
    assert.ok(new Date(rows[0].created_at).getTime() > Date.now() - 5000);
    assert.ok(new Date(rows[0].expires_at).getTime() > Date.now());
    assert.equal(rows[0].attempt_count, 0);
    assert.equal(rows[0].locked_until, null);
  } finally {
    await removeOtp(phone);
  }
});

test('production refuses development mode and uses the SMS mode by default', () => {
  const unsafe = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    "await import('./src/otp-config.js')"
  ], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'production',
      OTP_MODE: 'development',
      DEV_OTP_CODE: '123456'
    }
  });
  assert.notEqual(unsafe.status, 0);
  assert.match(unsafe.stderr, /permitted only when NODE_ENV=development/);

  const productionDefault = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    "const {OTP_CONFIG}=await import('./src/otp-config.js'); console.log(OTP_CONFIG.mode)"
  ], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: { PATH: process.env.PATH, NODE_ENV: 'production', OTP_MODE: 'sms' }
  });
  assert.equal(productionDefault.status, 0, productionDefault.stderr);
  assert.equal(productionDefault.stdout.trim(), 'sms');
});

test('production sends and verifies a per-phone random code through Yoola', () => {
  const script = `
    const { pool } = await import('./src/db.js');
    const { sendOtp, verifyOtp } = await import('./src/otp.js');
    const phone = '+25078' + String(Math.floor(Math.random() * 10000000)).padStart(7, '0');
    let message = '';
    globalThis.fetch = async (url, options) => {
      if (url !== 'https://yoolasms.com/api/v1/send.php') throw new Error('Unexpected SMS endpoint');
      message = JSON.parse(options.body).message;
      return { ok: true, status: 200, json: async () => ({ status: 'success', message_id: 'test-id' }) };
    };
    try {
      await pool.query('DELETE FROM otp_codes WHERE phone = $1', [phone]);
      const universalCodeAccepted = await verifyOtp(phone, '123456');
      await pool.query(
        'INSERT INTO otp_codes (phone, code, expires_at) VALUES ($1, $2, now() + interval \\'10 minutes\\')',
        [phone, '123456']
      );
      const staleDevelopmentCodeAccepted = await verifyOtp(phone, '123456');
      const delivery = await sendOtp(phone);
      const { rows } = await pool.query('SELECT code FROM otp_codes WHERE phone = $1', [phone]);
      const verified = await verifyOtp(phone, rows[0].code);
      await pool.query('DELETE FROM otp_codes WHERE phone = $1', [phone]);
      console.log(JSON.stringify({
        mode: delivery.mode,
        smsContainsIssuedCode: message.includes(rows[0].code),
        universalCodeAccepted,
        staleDevelopmentCodeAccepted,
        issuedCodeIsNotDevelopmentCode: rows[0].code !== '123456',
        issuedCodeVerified: verified
      }));
    } finally {
      await pool.query('DELETE FROM otp_codes WHERE phone = $1', [phone]);
      await pool.end();
    }
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'production',
      OTP_MODE: 'sms',
      YOOLA_API_KEY: 'local-otp-test-key',
      YOOLA_SENDER: 'JM_TEST'
    }
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim()), {
    mode: 'sms',
    smsContainsIssuedCode: true,
    universalCodeAccepted: false,
    staleDevelopmentCodeAccepted: false,
    issuedCodeIsNotDevelopmentCode: true,
    issuedCodeVerified: true
  });
});
