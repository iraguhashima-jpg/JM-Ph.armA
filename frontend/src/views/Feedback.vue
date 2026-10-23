<script setup>
import { ref, onMounted } from 'vue';
import api from '../api';
import AppLayout from '../components/AppLayout.vue';

const feedback = ref([]);
const loading = ref(true);
const error = ref('');
const notice = ref('');
const busyId = ref(null);

async function load() {
  loading.value = true;
  try {
    feedback.value = (await api.get('/patient-feedback')).data;
  } catch (e) {
    error.value = e.response?.data?.error || 'Could not load patient feedback.';
  } finally { loading.value = false; }
}

async function update(entry, status) {
  busyId.value = entry.id;
  error.value = '';
  const staff_response = status === 'FOLLOW_UP' || status === 'RESOLVED'
    ? (prompt('Optional response for the patient:') ?? '')
    : '';
  try {
    await api.patch(`/patient-feedback/${entry.id}`, { status, staff_response });
    notice.value = 'Feedback status updated.';
    await load();
  } catch (e) {
    error.value = e.response?.data?.error || 'Could not update feedback.';
  } finally { busyId.value = null; }
}

const labels = { NONE: 'No unwanted effect reported', EXPERIENCED: 'Unwanted effect reported', UNSURE: 'Cause uncertain' };
onMounted(load);
</script>

<template>
  <AppLayout>
    <template #title>Patient feedback</template>
    <div v-if="notice" class="notice">{{ notice }}</div>
    <div v-if="error" class="notice error-notice" role="alert">{{ error }}</div>
    <section class="toolbar"><div><h3>Medicine feedback</h3><p>Feedback is visible only to authorized users at your pharmacy.</p></div><button class="secondary" @click="load" :disabled="loading">Refresh</button></section>
    <div v-if="loading" class="empty">Loading feedback…</div>
    <div v-else-if="!feedback.length" class="empty panel">No patient feedback has been submitted.</div>
    <section v-else class="feedback-list">
      <article v-for="entry in feedback" :key="entry.id" class="feedback-row" :class="{ concern: entry.effect_status !== 'NONE' }">
        <div class="feedback-heading">
          <div><strong>{{ entry.patient_name }}</strong><span>{{ entry.medicine_name }} · Prescription #{{ entry.prescription_id }}</span></div>
          <span class="status" :class="entry.status.toLowerCase()">{{ entry.status.replace('_', ' ') }}</span>
        </div>
        <p v-if="entry.effect_status !== 'NONE'" class="warning">Possible unwanted medicine effect. Review promptly; this report is not a diagnosis.</p>
        <p class="description">{{ entry.description || labels[entry.effect_status] }}</p>
        <div class="meta"><span>{{ labels[entry.effect_status] }}</span><time>{{ new Date(entry.submitted_at).toLocaleString() }}</time><span v-if="entry.occurred_at">Occurred {{ new Date(entry.occurred_at).toLocaleString() }}</span></div>
        <div v-if="entry.staff_response" class="response">Staff response: {{ entry.staff_response }}</div>
        <div v-if="entry.status !== 'RESOLVED'" class="actions">
          <button v-if="entry.status === 'NEW'" class="secondary" :disabled="busyId === entry.id" @click="update(entry, 'ACKNOWLEDGED')">Acknowledge</button>
          <button v-if="entry.status !== 'FOLLOW_UP'" class="secondary" :disabled="busyId === entry.id" @click="update(entry, 'FOLLOW_UP')">Needs follow-up</button>
          <button class="primary" :disabled="busyId === entry.id" @click="update(entry, 'RESOLVED')">Resolve</button>
        </div>
      </article>
    </section>
  </AppLayout>
</template>

<style scoped>
.toolbar { display:flex; align-items:center; justify-content:space-between; gap:12px; margin:26px 0 16px; }
.toolbar h3 { margin:0 0 5px; font-size:17px; color:#17384b; }
.toolbar p { margin:0; font-size:12px; color:#71838e; }
.panel,.feedback-row { background:#fff; border:1px solid #e5ecef; border-radius:10px; }
.feedback-list { display:grid; gap:10px; }
.feedback-row { padding:17px 19px; }
.feedback-row.concern { border-left:4px solid #c14956; }
.feedback-heading { display:flex; justify-content:space-between; gap:12px; align-items:flex-start; }
.feedback-heading strong,.feedback-heading span { display:block; }
.feedback-heading strong { color:#17384b; font-size:14px; }
.feedback-heading div > span { color:#71838e; font-size:12px; margin-top:4px; }
.status { padding:5px 8px; border-radius:6px; background:#eef4f6; font-size:10px; font-weight:700; }
.status.new { background:#fff0e1; color:#a35d19; }
.warning { margin:12px 0 4px; color:#a33240; font-size:12px; font-weight:700; }
.description { margin:12px 0; color:#344b58; font-size:13px; white-space:pre-wrap; }
.meta { display:flex; flex-wrap:wrap; gap:12px; color:#7b8d97; font-size:11px; }
.response { padding:10px 0; color:#526772; font-size:12px; }
.actions { display:flex; justify-content:flex-end; gap:8px; margin-top:14px; }
.empty { padding:24px; text-align:center; color:#7d8e99; }
.notice { margin:12px 0; padding:10px 12px; background:#e4f7ef; color:#087762; border-radius:7px; font-size:12px; }
.error-notice { background:#ffebed; color:#b8404b; }
@media(max-width:600px) { .toolbar { align-items:flex-start; } .feedback-heading { flex-direction:column; } .actions { justify-content:flex-start; flex-wrap:wrap; } }
</style>
