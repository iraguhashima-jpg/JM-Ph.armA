import { pool } from './db.js';
import { normalizePhone, sendSms } from './sms.js';
import { randomInt } from 'node:crypto';

export async function sendRealOtp(phone) {
  const cleanPhone = normalizePhone(phone);
  if (!cleanPhone) throw new Error('Enter a valid phone number.');

  const code = String(randomInt(100000, 1000000));
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
  await pool.query(
    `INSERT INTO otp_codes (phone, code, expires_at) VALUES ($1, $2, $3)
     ON CONFLICT (phone) DO UPDATE SET code = $2, expires_at = $3`,
    [cleanPhone, code, expiresAt]
  );

  const result = await sendSms({
    to: cleanPhone,
    body: `Your MediFlow verification code is ${code}. It expires in 10 minutes.`
  });
  if (!result.ok) {
    await pool.query('DELETE FROM otp_codes WHERE phone = $1', [cleanPhone]);
    throw new Error(result.error || 'Could not send the verification code.');
  }

  return cleanPhone;
}
