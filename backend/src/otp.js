import 'dotenv/config';
import { pool } from './db.js';
import { normalizePhone, sendSms } from './sms.js';
import { randomInt } from 'node:crypto';
import { DEVELOPMENT_OTP_CODE, OTP_CONFIG } from './otp-config.js';

const OTP_LIFETIME_MS = 10 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const OTP_LOCKOUT_MS = 15 * 60 * 1000;

export async function sendOtp(phone) {
  const cleanPhone = normalizePhone(phone);
  if (!cleanPhone) throw new Error('Enter a valid phone number.');

  let code = OTP_CONFIG.developmentCode;
  if (OTP_CONFIG.mode === 'sms') {
    do {
      code = String(randomInt(100000, 1000000));
    } while (code === DEVELOPMENT_OTP_CODE);
  }
  const expiresAt = new Date(Date.now() + OTP_LIFETIME_MS);
  let saved;
  try {
    saved = await pool.query(
      `INSERT INTO otp_codes (phone, code, expires_at, attempt_count, locked_until)
       VALUES ($1, $2, $3, 0, NULL)
       ON CONFLICT (phone) DO UPDATE
         SET code = $2, expires_at = $3, created_at = now(),
             attempt_count = 0, locked_until = NULL
         WHERE otp_codes.locked_until IS NULL OR otp_codes.locked_until <= now()
       RETURNING phone`,
      [cleanPhone, code, expiresAt]
    );
  } catch (cause) {
    const error = new Error('Could not persist the verification code.', { cause });
    error.code = 'OTP_STORAGE_FAILURE';
    throw error;
  }
  if (!saved.rowCount) {
    const error = new Error('Too many incorrect attempts. Wait 15 minutes, then request a new code.');
    error.code = 'OTP_LOCKED';
    throw error;
  }

  if (OTP_CONFIG.mode === 'development') {
    return { phone: cleanPhone, mode: 'development' };
  }

  const result = await sendSms({
    to: cleanPhone,
    body: `Your JM PHARMA verification code is ${code}. It expires in 10 minutes.`
  });
  if (!result.ok) {
    try {
      await pool.query('DELETE FROM otp_codes WHERE phone = $1', [cleanPhone]);
    } catch (cause) {
      const error = new Error('Could not remove the undelivered verification code.', { cause });
      error.code = 'OTP_STORAGE_FAILURE';
      throw error;
    }
    const error = new Error(result.error || 'Could not send the verification code.');
    error.code = result.code || 'SMS_PROVIDER_FAILURE';
    throw error;
  }

  return { phone: cleanPhone, mode: 'sms' };
}

export async function verifyOtpDetailed(phone, submittedCode) {
  const cleanPhone = normalizePhone(phone);
  if (!cleanPhone || typeof submittedCode !== 'string') {
    return { verified: false, reason: 'invalid' };
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(`
      SELECT code, expires_at, attempt_count, locked_until
      FROM otp_codes
      WHERE phone = $1
      FOR UPDATE
    `, [cleanPhone]);
    const record = rows[0];
    const now = Date.now();

    if (!record || new Date(record.expires_at).getTime() <= now ||
        (record.locked_until && new Date(record.locked_until).getTime() > now)) {
      await client.query('COMMIT');
      if (!record) return { verified: false, reason: 'not_found' };
      if (new Date(record.expires_at).getTime() <= now) {
        return { verified: false, reason: 'expired' };
      }
      return { verified: false, reason: 'locked' };
    }

    const matches = record.code === submittedCode &&
      !(OTP_CONFIG.mode === 'sms' && submittedCode === DEVELOPMENT_OTP_CODE);
    if (!matches) {
      const attempts = record.attempt_count + 1;
      const lockedUntil = attempts >= OTP_MAX_ATTEMPTS
        ? new Date(now + OTP_LOCKOUT_MS)
        : null;
      await client.query(
        'UPDATE otp_codes SET attempt_count = $1, locked_until = $2 WHERE phone = $3',
        [attempts, lockedUntil, cleanPhone]
      );
      await client.query('COMMIT');
      return { verified: false, reason: attempts >= OTP_MAX_ATTEMPTS ? 'locked' : 'invalid' };
    }

    await client.query('DELETE FROM otp_codes WHERE phone = $1', [cleanPhone]);
    await client.query('COMMIT');
    return { verified: true };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function verifyOtp(phone, submittedCode) {
  const result = await verifyOtpDetailed(phone, submittedCode);
  return result.verified;
}
