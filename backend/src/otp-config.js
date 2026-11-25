import 'dotenv/config';

export const DEVELOPMENT_OTP_CODE = '123456';

export function loadOtpConfig(env = process.env) {
  const mode = env.OTP_MODE?.trim().toLowerCase() || 'sms';
  const nodeEnv = env.NODE_ENV?.trim().toLowerCase();

  if (!['sms', 'development'].includes(mode)) {
    throw new Error('OTP_MODE must be either "sms" or "development".');
  }

  if (mode === 'development') {
    if (nodeEnv !== 'development') {
      throw new Error('Development OTP mode is permitted only when NODE_ENV=development.');
    }
    if ((env.DEV_OTP_CODE?.trim() || DEVELOPMENT_OTP_CODE) !== DEVELOPMENT_OTP_CODE) {
      throw new Error('DEV_OTP_CODE must be 123456 in development OTP mode.');
    }
  }

  return Object.freeze({
    mode,
    developmentCode: mode === 'development' ? DEVELOPMENT_OTP_CODE : null
  });
}

export const OTP_CONFIG = loadOtpConfig();
