import 'dotenv/config';

const YOOLA_API_URL = 'https://yoolasms.com/api/v1/send.php';
const YOOLA_API_KEY = process.env.YOOLA_API_KEY?.trim() || '';
const YOOLA_SENDER = process.env.YOOLA_SENDER?.trim() || 'JMPHARMA';

export function normalizePhone(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const input = raw.trim();
  if (!/^[+\d\s().-]+$/.test(input) || (input.includes('+') && !input.startsWith('+')) || (input.match(/\+/g) || []).length > 1) {
    return null;
  }

  const digits = input.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) return null;

  let normalized;
  if (input.startsWith('+')) normalized = `+${digits}`;
  else if (digits.startsWith('00')) normalized = `+${digits.slice(2)}`;
  else if (digits.startsWith('250')) normalized = `+${digits}`;
  else if (digits.startsWith('0')) normalized = `+250${digits.slice(1)}`;
  else normalized = `+250${digits}`;

  return normalized.replace(/\D/g, '').length <= 15 ? normalized : null;
}

export async function sendSms({ to, body }) {
  const phone = normalizePhone(to);
  if (!phone) return { ok: false, provider: 'yoola', error: 'Enter a valid phone number.' };
  if (typeof body !== 'string' || !body.trim()) {
    return { ok: false, provider: 'yoola', error: 'SMS message cannot be empty.' };
  }
  if (!YOOLA_API_KEY) {
    return {
      ok: false,
      provider: 'yoola',
      code: 'SMS_NOT_CONFIGURED',
      error: 'YOOLA_API_KEY is not configured.'
    };
  }

  let response;
  try {
    response = await fetch(YOOLA_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone,
        message: body.trim(),
        api_key: YOOLA_API_KEY,
        sender: YOOLA_SENDER
      }),
      signal: AbortSignal.timeout(15000)
    });
  } catch (error) {
    return {
      ok: false,
      provider: 'yoola',
      code: 'SMS_UNAVAILABLE',
      error: error.name === 'TimeoutError' ? 'Yoola SMS request timed out.' : 'Could not reach Yoola SMS.'
    };
  }

  let result;
  try {
    result = await response.json();
  } catch {
    return {
      ok: false,
      provider: 'yoola',
      code: 'SMS_PROVIDER_FAILURE',
      error: `Yoola SMS returned an invalid response (HTTP ${response.status}).`
    };
  }

  if (!response.ok || result?.status?.toLowerCase() !== 'success') {
    return {
      ok: false,
      provider: 'yoola',
      code: 'SMS_PROVIDER_FAILURE',
      error: result?.message || `Yoola SMS rejected the message (HTTP ${response.status}).`
    };
  }

  return {
    ok: true,
    provider: 'yoola',
    providerMessageId: result.message_id || result.id || null
  };
}

export const SMS_INFO = Object.freeze({
  provider: 'yoola',
  configured: Boolean(YOOLA_API_KEY),
  sender: YOOLA_SENDER
});
