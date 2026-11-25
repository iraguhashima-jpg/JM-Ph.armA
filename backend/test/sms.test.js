import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

process.env.YOOLA_API_KEY = 'local-unit-test-key';
process.env.YOOLA_SENDER = 'MEDIFLOW_TEST';

const { normalizePhone, sendSms, SMS_INFO } = await import('../src/sms.js');

test('normalizes Rwandan local, international, and 00-prefixed phone numbers', () => {
  assert.equal(normalizePhone('0788 123 456'), '+250788123456');
  assert.equal(normalizePhone('+250 788-123-456'), '+250788123456');
  assert.equal(normalizePhone('00250788123456'), '+250788123456');
  assert.equal(normalizePhone('not a phone'), null);
  assert.equal(normalizePhone('call 0788123456'), null);
});

test('sends through Yoola and returns the provider message id', async () => {
  const originalFetch = globalThis.fetch;
  let request;
  globalThis.fetch = async (url, options) => {
    request = { url, options };
    return {
      ok: true,
      status: 200,
      json: async () => ({ status: 'success', message_id: 'local-message-id' })
    };
  };

  try {
    const result = await sendSms({ to: '0788123456', body: 'Verification code' });
    assert.deepEqual(result, {
      ok: true,
      provider: 'yoola',
      providerMessageId: 'local-message-id'
    });
    assert.equal(request.url, 'https://yoolasms.com/api/v1/send.php');
    assert.equal(request.options.headers['Content-Type'], 'application/json');
    assert.equal(request.options.signal.aborted, false);
    assert.deepEqual(JSON.parse(request.options.body), {
      phone: '+250788123456',
      message: 'Verification code',
      api_key: 'local-unit-test-key',
      sender: 'MEDIFLOW_TEST'
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('does not report failed Yoola delivery as success', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ status: 'error', message: 'Invalid destination' })
  });

  try {
    const result = await sendSms({ to: '0788123456', body: 'Verification code' });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'Invalid destination');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('does not report success when Yoola returns a non-JSON response', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 502,
    json: async () => { throw new SyntaxError('invalid json'); }
  });

  try {
    const result = await sendSms({ to: '0788123456', body: 'Verification code' });
    assert.equal(result.ok, false);
    assert.match(result.error, /invalid response/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('reports Yoola configuration without exposing the API key', () => {
  assert.equal(SMS_INFO.provider, 'yoola');
  assert.equal(SMS_INFO.configured, true);
  assert.equal(SMS_INFO.sender, 'MEDIFLOW_TEST');
  assert.equal(JSON.stringify(SMS_INFO).includes('local-unit-test-key'), false);
});

test('uses the JM PHARMA sender ID when no provider sender is configured', () => {
  const child = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    "const {SMS_INFO}=await import('./src/sms.js'); console.log(JSON.stringify({sender:SMS_INFO.sender}));"
  ], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: { ...process.env, YOOLA_SENDER: '' }
  });

  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout.trim()), { sender: 'JMPHARMA' });
});

test('does not claim that SMS was sent when the Yoola key is missing', () => {
  const child = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    "const {sendSms}=await import('./src/sms.js'); console.log(JSON.stringify(await sendSms({to:'0788123456',body:'test'})));"
  ], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: { ...process.env, YOOLA_API_KEY: '' }
  });

  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout.trim());
  assert.equal(result.ok, false);
  assert.match(result.error, /YOOLA_API_KEY is not configured/);
});
