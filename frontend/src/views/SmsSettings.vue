<script setup>
import { ref, onMounted } from 'vue';
import api from '../api';
import AppLayout from '../components/AppLayout.vue';

const loading = ref(true);
const busy = ref(false);
const notice = ref('');
const error = ref('');
const testPhone = ref('');
const testResult = ref(null);

const configuration = ref({
  provider: 'yoola',
  configured: false,
  sender: 'JMPHARMA'
});

async function load() {
  loading.value = true;
  try {
    const r = await api.get('/settings/sms');
    configuration.value = {
      provider: r.data.provider || 'yoola',
      configured: !!r.data.configured,
      sender: r.data.sender || 'JMPHARMA'
    };
  } catch (e) {
    error.value = e.response?.data?.error || 'Could not load settings.';
  } finally { loading.value = false; }
}

async function testSms() {
  testResult.value = null;
  error.value = '';
  if (!testPhone.value.trim()) { error.value = 'Enter a phone number.'; return; }
  busy.value = true;
  try {
    const r = await api.post('/settings/sms/test', { to: testPhone.value.trim() });
    testResult.value = r.data;
    if (r.data.ok) notice.value = 'Test SMS sent successfully.';
  } catch (e) {
    testResult.value = { ok: false, error: e.response?.data?.error || 'Test failed.' };
  } finally { busy.value = false; }
}

onMounted(load);
</script>

<template>
  <AppLayout>
    <template #title>SMS Settings</template>

    <div v-if="notice" class="notice">{{ notice }}</div>
    <div v-if="error" class="notice error-notice">{{ error }}</div>
    <div v-if="loading" class="empty">Loading…</div>

    <template v-else>
      <section class="panel">
        <div class="panel-head">
          <h4>SMS configuration</h4>
          <p class="muted">Yoola SMS credentials are managed by the server environment and are never shown here.</p>
        </div>
        <div class="form-body">
          <div class="status-row">
            <span class="status-label">Current status:</span>
            <span class="pill" :class="configuration.configured ? 'green' : 'red'">
              {{ configuration.configured ? 'Ready to send' : 'Not configured' }}
            </span>
          </div>

          <p>Provider: <strong>{{ configuration.provider }}</strong></p>
          <p>Sender ID: <strong>{{ configuration.sender }}</strong></p>
          <p v-if="!configuration.configured" class="muted">
            Set <code>YOOLA_API_KEY</code> and optionally <code>YOOLA_SENDER</code> on the backend,
            then restart the server.
          </p>
          <p class="muted">The sender ID must be approved by your SMS provider before delivery.</p>
        </div>
      </section>

      <section class="panel">
        <div class="panel-head">
          <h4>Send a test SMS</h4>
          <p class="muted">Confirm everything works before scheduling reminders.</p>
        </div>
        <div class="form-body">
          <label>Phone number to test</label>
          <input v-model="testPhone" type="tel" placeholder="+250788xxxxxx">
          <div class="actions">
            <button class="secondary" :disabled="busy" @click="testSms">
              {{ busy ? 'Sending…' : 'Send test SMS' }}
            </button>
          </div>

          <div v-if="testResult" class="test-result" :class="testResult.ok ? 'ok' : 'err'">
            <strong>{{ testResult.ok ? '✓ Test successful' : '✗ Test failed' }}</strong>
            <pre>{{ JSON.stringify(testResult, null, 2) }}</pre>
          </div>
        </div>
      </section>
    </template>
  </AppLayout>
</template>

<style scoped>
.panel { background: #fff; border: 1px solid #e5ecef; border-radius: 14px; overflow: hidden; margin-bottom: 20px; }
.panel-head { padding: 18px 22px 14px; border-bottom: 1px solid #eef4f6; }
.panel-head h4 { font: 700 14px Manrope, sans-serif; color: #1c3a4c; margin: 0 0 4px; }
.panel-head .muted { font-size: 12px; margin: 0; color: #7d8e99; }
.form-body { padding: 20px 22px 24px; display: flex; flex-direction: column; gap: 4px; }
label { font-size: 12px; font-weight: 700; color: #354a58; margin-top: 12px; margin-bottom: 6px; display: block; }
input, select { width: 100%; padding: 11px 13px; border: 1px solid #dce5e9; border-radius: 9px; font-size: 13px; font-family: inherit; background: #fff; }
input:focus, select:focus { outline: none; border-color: #0d9c85; box-shadow: 0 0 0 3px rgba(13,156,133,0.08); }
.status-row { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; }
.status-label { font-size: 12px; color: #7d8e99; }
.pill { display: inline-block; padding: 4px 10px; border-radius: 12px; font-size: 11px; font-weight: 700; }
.pill.green { background: #e2f7ed; color: #07836c; }
.pill.red { background: #ffebed; color: #c14956; }
.actions { margin-top: 18px; display: flex; gap: 10px; }
.primary { border: 0; border-radius: 10px; padding: 11px 20px; font-size: 13px; font-weight: 700; background: #078c78; color: #fff; cursor: pointer; font-family: inherit; }
.primary:hover { background: #067563; }
.primary:disabled { opacity: 0.6; cursor: wait; }
.secondary { border: 1px solid #d3ebe4; background: #e9f5f2; color: #087b6b; border-radius: 10px; padding: 11px 20px; font-size: 13px; font-weight: 700; cursor: pointer; font-family: inherit; }
.secondary:disabled { opacity: 0.6; cursor: wait; }
.test-result { margin-top: 16px; padding: 14px 16px; border-radius: 10px; font-size: 13px; }
.test-result.ok { background: #e4f7ef; color: #087762; border: 1px solid #cceee1; }
.test-result.err { background: #ffebed; color: #b8404b; border: 1px solid #f5c6cb; }
.test-result pre { margin: 8px 0 0; font-size: 11px; white-space: pre-wrap; word-break: break-all; }
.notice { margin: 15px 0; padding: 11px 14px; background: #e4f7ef; color: #087762; border: 1px solid #cceee1; border-radius: 9px; font-size: 12px; }
.error-notice { background: #ffebed; color: #b8404b; border-color: #f5c6cb; }
.empty { padding: 30px; text-align: center; color: #8b9ba3; font-size: 13px; }
.toggle-label { display: flex; align-items: flex-start; gap: 12px; padding: 12px 0; cursor: pointer; font-weight: 500; margin-top: 0; }
.toggle-label input[type="checkbox"] { width: 20px; height: 20px; margin: 2px 0 0; }
.toggle-label small { display: block; color: #94a1a8; font-size: 12px; font-weight: 400; margin-top: 4px; line-height: 1.5; }
</style>
